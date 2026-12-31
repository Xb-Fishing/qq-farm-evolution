'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const test = require('node:test');
const temp = fs.realpathSync(os.tmpdir());
const repo = fs.realpathSync(path.join(__dirname, '../..'));
assert.ok(temp !== repo && !temp.startsWith(repo + path.sep));
const prefix = path.resolve(temp, 'farm-ranch-service-');
assert.equal(path.dirname(prefix), temp);
const root = fs.mkdtempSync(prefix);
assert.equal(fs.realpathSync(root), root);
function fixturePath(name) {
  const target = path.resolve(root, name);
  assert.equal(path.dirname(target), root);
  assert.equal(fs.existsSync(target), false);
  return target;
}
process.env.FARM_DATA_DIR = root;
process.env.FARM_PRIVATE_CONFIG_FILE = fixturePath('private-config.json');
process.env.FARM_LOG_DIR = fixturePath('logs');
process.env.FARM_SESSION_LOG_DIR = fixturePath('session-logs');
const codec = require('../src/services/ranch-codec');
const { pack, unpack, encode, decode } = require('../src/runtime/session-codec');
const { createRanchService } = require('../src/services/ranch-service');
const { metadata: { facilities: facilityConfigs } } = require('../src/services/ranch-model');
const { createGameSceneCoordinator } = require('../src/runtime/game-scene-coordinator');
test.after(() => {
  // Run after the daily-feedback exit flush, which can otherwise recreate the fixture directory.
  process.once('exit', () => {
    assert.equal(fs.realpathSync(root), root);
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false);
  });
});
function fixture(upgrade = false, initialTime = 1800000000000) {
  const file = fixturePath(`operations-${Math.random().toString(16).slice(2)}.json`);
  let now = initialTime; let gameOffset = 0; let allowed = true; let failure = false; let malformed = false;
  let gold = upgrade ? 50000 : 100; let price = 10; let grass = 50; let writes = 0;
  let nextAnimal = 8;
  const cubs = new Map();
  const calls = []; const leases = []; let ws = {}; let gid = 42; let epoch = 0; let beforeWrite;
  const facilities = [
    { instance_id: '11', facility_id: 6001002, module_type: 6, state: 1, level: 2, capacity: 4,
      ranch: { ranch_inst_id: '11', capacity: 4, animal_count: 1, husbandry_type: 1,
        animals: [{ ranch_inst_id: '11', animal_inst_id: 7, animal_id: '60001', can_deliver: true, can_harvest: true }] } },
    { instance_id: '22', facility_id: 7001001, module_type: 8, state: 1, level: 1, capacity: 100, feed_machine: { feed_count: 10 } },
  ];
  if (upgrade) {
    Object.assign(facilities[0], { facility_id: 6001001, level: 1, capacity: 3, upgrade_state: 0, upgrade_end_time: '0' });
    facilities[0].ranch.capacity = 3;
  }
  const network = {
    getWs: () => ws, isConnected: () => true, getUserState: () => ({ gid }),
    getRanchSceneState: () => scene.snapshot(),
    withRanchScene: async (callback, options) => {
      leases.push(options.maxCalls);
      if (f.realScene) return scene.run(callback, options);
      const value = await callback({ initial: f.initial, assertCurrent() {} });
      now += f.restoreDelayMs || 0;
      return value;
    },
    sendMsgAsync: async (service, method, wire) => {
      calls.push(method);
      if (f.onRead) await f.onRead(method);
      const route = Object.values(codec.ROUTES).find(x => x.method === method && x.service === service);
      const request = codec.decode(route.request, wire); let reply;
      if (method === 'PlayerSceneLogin') {
        const id = request.global_scene_id;
        if (id === 1 && f.failRestore) throw new Error('synthetic farm restoration failure');
        reply = { global_scene_id: id, ...(id === 2
          ? { big_farm_scene_ext_data: codec.encode('SceneData', { homestead_cells: { grid_width: 10, grid_height: 10, facilities } }) }
          : { farm_scene_ext_data: Buffer.from([1]) }) };
      } else if (method === 'AllCells') reply = { grid_width: 10, grid_height: 10, facilities: malformed && writes ? [{ ...facilities[0], instance_id: '0' }] : facilities };
      else if (method === 'GetBag') reply = { global_scene_id: 2,
        physical_items: [{ id: '7001', count: String(grass) }, ...[...cubs].map(([id, count]) => ({ id, count: String(count) })), ...f.lockedCubs, ...f.products.filter(row => BigInt(row.count) > 0n)],
        virtual_items: [{ id: '1007', count: String(gold) }, ...(upgrade ? [{ id: '1102', count: String(f.upgradeExp ?? 40000) }] : [])] };
      else if (method === 'GetFacilityDetail') {
        const facility = facilities.find(row => row.instance_id === request.instance_id);
        assert.ok(facility);
        reply = { info: { instance_id: facility.instance_id, facility_id: facility.facility_id, module_type: facility.module_type,
          level: facility.level, upgrade_cost: f.upgradeCosts ?? [{ id: '1007', count: String(f.upgradeCost) }] } };
      }
      else if (method === 'ShopProfiles') {
        assert.equal(request.global_scene_id, 2);
        reply = { shop_profiles: [5, 6].map(shop_id => ({ shop_id, global_scene_ids: [2] })) };
        if (f.period) reply.shop_profiles.push({ shop_id: '7', is_rotation_shop: true, global_scene_ids: [2],
          rotation_state: codec.encode('MarketPeriod', f.period) });
      }
      else if (method === 'RotationShopInfo') { assert.equal(request.shop_id, '7'); reply = f.market; }
      else if (method === 'ShopInfo') reply = { goods_list: f.goods() };
      else if (method === 'GetMallListBySlotType') {
        assert.equal(request.slot_type, 6);
        assert.equal(request.global_scene_id, 2);
        f.mallOpens.push(request.is_manual_open);
        reply = { goods_list: f.mallGoodsRequireOpen && !request.is_manual_open ? [] : f.mallGoods };
      }
      else if (method === 'TaskInfo') reply = { task_info: { growth_tasks: f.tasks } };
      else if (method === 'EnterHomestead') {
        assert.ok(f.friendHosts.includes(request.host_gid));
        assert.equal(request.reason, 2);
        f.friendVisits.push(request.host_gid);
        reply = { basic: { gid: request.host_gid, name: '测试好友' }, is_tourist: f.tourist === true,
          homestead_cells: { facilities: f.friendFacilityIds.map(instance_id => ({ instance_id, ...f.friendFacility })) } };
      } else if (method === 'GetRanchDetail') {
        assert.ok(f.friendHosts.includes(request.host_gid));
        reply = { ranches: f.friendRanches };
      } else if (method === 'GetRanchOpTimes') {
        reply = { ops: f.opTimes || [{ op_id: '11009', times_limit: '2', used_times: '0', remaining_times: '2' }] };
      } else if (method === 'LeaveHomestead') {
        assert.ok(f.friendHosts.includes(request.host_gid));
        reply = {};
      } else {
        if (f.queueFull) throw decode(encode(Object.assign(new Error('synthetic request queue full'), { isLocalRequestRejection: true })));
        if (f.rejectUnsent) throw Object.assign(new Error('synthetic budget rejection'), { isGovernedRejection: true, governedReason: 'budget_total' });
        beforeWrite?.(); writes++;
        if (f.rejectUpgrade && method === 'UpgradeBuilding')
          throw Object.assign(new Error('synthetic decline'), { isServerBusinessError: true });
        if (failure) throw decode(encode(Object.assign(new Error('synthetic write failure'),
          { code: typeof failure === 'string' ? failure : 'LOCAL_REQUEST_TIMEOUT' })));
        if (f.onCan && ['FeedAnimal', 'Use'].includes(method)) {
          reply = await f.onCan(method, request);
        } else if (method === 'PutHazard') {
          assert.deepEqual(request, { host_gid: '73', ranch_inst_id: '51', count: '1', op_id: '11003' });
          const hazard = { hazard_id: String(36 + writes), owner: String(gid), hazard_type: 1 };
          f.friendRanches[0].hazards.push(hazard);
          const op = f.opTimes.find(x => x.op_id === '11003');
          reply = { actual_count: '1', remaining_times: String(Number(op.remaining_times) - 1), hazards: [hazard], rewards: [] };
        } else if (method === 'BatchClaimTaskReward') {
          reply = await f.claimTasks(request);
        } else if (method === 'ClientReportProgress') {
          assert.deepEqual(request, { task_id: '300008', progress: '1' });
          f.tasks.find(task => task.id === request.task_id).progress = request.progress;
          reply = { task_info: { growth_tasks: f.tasks } };
        } else if (method === 'UpgradeBuilding' || method === 'CompleteBuildingUpgrade') {
          const facility = facilities.find(row => row.instance_id === request.inst_id);
          assert.ok(facility);
          const current = facilityConfigs.find(row => row.facility_id === facility.facility_id);
          const target = facilityConfigs.find(row => row.facility_id === current.next_facility_id);
          assert.ok(target);
          if (method === 'UpgradeBuilding') {
            gold -= f.upgradeCost;
            facility.upgrade_state = 1;
            facility.upgrade_end_time = String(Math.floor(now / 1000) + 10);
            reply = { upgrade: { inst_id: request.inst_id, target_facility_id: target.facility_id, target_level: target.level,
              state: 1, end_time: facility.upgrade_end_time } };
          } else {
            Object.assign(facility, { facility_id: target.facility_id, level: target.level, capacity: target.capacity,
              upgrade_state: 0, upgrade_end_time: '0' });
            if (facility.ranch) facility.ranch.capacity = target.capacity;
            reply = { facility, item: { inst_id: request.inst_id, facility_id: target.facility_id, level: target.level } };
          }
        } else if (method === 'RotationBuyGoods') {
          f.exchange = request;
          const good = f.market.goods.find(row => row.goods_id === request.goods_id);
          const discounted = Number(good.discount_price) > 0 && Number(good.discount_start_time) * 1000 <= now
            && now < Number(good.discount_end_time) * 1000;
          const amount = Number(f.exchangePrice ?? (discounted ? good.discount_price : good.cost_count)) * request.count;
          if (good.cost_item_id === '1007') gold -= amount;
          else f.cubs.set(good.cost_item_id, f.cubs.get(good.cost_item_id) - amount);
          good.limit_used = String(Number(good.limit_used || 0) + request.count);
          const reward = request.count * Number(good.item_count);
          if (!f.skipMarketCredit) f.cubs.set(good.item_id, (f.cubs.get(good.item_id) || 0) + reward);
          reply = { card: good, awards: [{ id: good.item_id, count: String(reward) }] };
        } else if (method === 'BuyGoods') {
          if (f.onBuy) await f.onBuy(request);
          const good = f.goods().find(row => row.id === request.goods_id);
          const count = Number(request.num);
          const cost = Number(request.price) * count;
          const quantity = Number(good.item_count) * count;
          gold -= cost;
          cubs.set(good.item_id, (cubs.get(good.item_id) || 0) + quantity);
          if (good.limit_count) good.bought_num = String(Number(good.bought_num ?? 0) + count);
          reply = { goods: { id: good.id }, cost_items: [{ id: '1007', count: String(cost) }], get_items: [{ id: good.item_id, count: String(quantity) }] };
        } else if (method === 'Purchase') {
          assert.deepEqual(request, { goods_id: f.mallGoods[0].goods_id, count: '1' });
          reply = { goods_id: request.goods_id, success: true, reward_items: f.mallGoods[0].reward_items,
            purchase_limit: { type: 1, bought_count: '1', limit_count: '1' } };
          if (!f.keepMallCatalogStale) f.mallGoods[0].purchase_limit.bought_count = '1';
        } else if (method === 'Sell') {
          const earned = new Map();
          for (const stack of request.items) {
            const original = f.products.find(row => row.id === stack.id && row.uid === stack.uid);
            assert.ok(original);
            original.count = (BigInt(original.count) - BigInt(stack.count)).toString();
            for (const price of original.show.sells) earned.set(price.id, (earned.get(price.id) || 0n) + BigInt(price.count) * BigInt(stack.count));
          }
          reply = { sell_items: request.items.map(({ id, uid, count }) => ({ id, uid, count })),
            get_items: [...earned].map(([id, count]) => ({ id, count: count.toString() })) };
        } else if (method === 'StrokeAnimal') {
          const room = f.friendRanches[0];
          const animal = room.animals.find(row => row.animal_inst_id === request.target.animal_inst_id);
          assert.ok(animal);
          animal.mutation.stroked_gids = ['42'];
          reply = { ranches: [room], op_result: { facility_inst_id: room.ranch_inst_id, kind: 1, target_id: String(animal.animal_inst_id) },
            remaining_times: '1' };
        } else if (method === 'StealProduce') {
          assert.ok(f.friendHosts.includes(request.host_gid));
          if (f.stealReply) reply = f.stealReply(request);
          else {
            assert.deepEqual(request.targets, [{ ranch_inst_id: '51', slot_index: 0 }]);
            reply = { op_results: [{ facility_inst_id: '51', kind: 2, target_id: '0', rewards: [{ id: '1060001', count: '1' }] }] };
          }
        } else if (method === 'CleanAllRanch' && f.friendHosts.includes(request.host_gid)) {
          assert.deepEqual(request.ranch_inst_ids, f.cleanFacilityIds);
          reply = { op_results: [{ facility_inst_id: '51', kind: 3, target_id: '2' }] };
        } else if (method === 'AddFeed') {
          grass -= request.add_count;
          if (f.fillMachine) facilities[1].feed_machine.feed_count += request.add_count;
          reply = { consumed: [{ id: '7001', count: String(request.add_count) }] }; }
        else if (method === 'PlaceAnimal') {
          reply = { op_results: request.items.map(({ ranch_inst_id, animal_id, giant_cub_item_id }) => {
            const room = facilities.find(row => row.instance_id === ranch_inst_id).ranch;
            const animal_inst_id = nextAnimal++;
            const item = Number(giant_cub_item_id) > 0 ? giant_cub_item_id : animal_id;
            if (!f.skipCubDebit) cubs.set(item, cubs.get(item) - 1);
            room.animals.push({ ranch_inst_id, animal_id, animal_inst_id, ...(item !== animal_id && { mutation: { mutation_type: 1 } }) });
            room.animal_count++;
            return { facility_inst_id: ranch_inst_id, kind: 1, target_id: String(animal_inst_id) };
          }) };
        } else reply = { op_results: [{ facility_inst_id: '11', kind: 1, target_id: '7' }] };
      }
      if (route.writing && f.mutateReply) reply = f.mutateReply(reply);
      return { body: codec.encode(route.reply, reply) };
    },
  };
  const send = network.sendMsgAsync;
  const scene = createGameSceneCoordinator({
    identity: () => ({ key: `ranch-fixture:${gid}:${epoch}`, connected: true, level: 30 }),
    priority: () => f.farmPriority === true,
    profile: () => ({ totalLimit: 80, perMethodLimit: 30, windowCount: f.sceneWindowCount ?? 0, top: [] }),
    encodeScene: id => codec.encode('PlayerSceneLoginRequest', { global_scene_id: id }),
    decodeScene: body => codec.decode('PlayerSceneLoginReply', body),
    send,
  });
  network.sendMsgAsync = (...args) => f.realScene ? scene.send(...args) : send(...args);
  const make = getFriendTargets => createRanchService({ network, file: () => file, wallNow: () => f.wallNow(), stealDelay: () => f.delayMs || 0,
    readFarmBag: async () => f.farmBag ? f.farmBag() : { item_bag: { items: [] } },
    rediscoveryMinutes: () => f.rediscoveryMinutes ?? null,
    randomInterval: (min, max) => f.randomInterval ? f.randomInterval(min, max) : Math.floor((min + max) / 2), now: () => now + gameOffset, quoteNow: () => now, canAutomate: () => allowed && !f.quiet, canQuiet: () => allowed && f.quiet === true,
    getFriendTargets: getFriendTargets || (known => { f.usedKnownRoster = known; if (f.rosterError) throw f.rosterError; return f.friendRoster; }),
    canVisitFriend: gid => !f.friendQuiet && !f.blockedFriends.includes(gid) });
  const f = { service: make(), make, time: () => now + gameOffset, wallNow: Date.now, calls, leases, scene, file, cubs, facilities, lockedCubs: [], products: [], tasks: [], friendRanches: [], upgradeCost: 14000,
    mallGoods: [], mallOpens: [],
    friendHosts: ['73'], friendVisits: [], friendRoster: [], blockedFriends: [], friendFacilityIds: ['51'], cleanFacilityIds: ['51'],
    goods: () => [{ id: '10002', item_id: '60001', item_count: '1', price: String(price), unlocked: true }], get writes() { return writes; }, advance: ms => { now += ms; }, correctGameClock: ms => { gameOffset = ms; },
    grass: n => { grass = n; }, price: n => { price = n; }, gold: n => { gold = n; }, timeout: (value = true) => { failure = value; }, malformed: () => { malformed = true; },
    allow: value => { allowed = value; }, beforeWrite: fn => { beforeWrite = fn; },
    reconnect: (player = gid) => { ws = {}; gid = player; epoch++; } };
  return f;
}
async function quoteBuy(f) {
  const result = await f.service.prepare('buy', { shopId: '5', goodsId: '10002', count: 1 });
  assert.equal(result.ok, true, JSON.stringify(result)); return result.data.id;
}

async function setOnlyAutomation(f, flags) {
  const { data: { policy } } = await f.service.getAutomation();
  const result = await f.service.setAutomation({ ...policy, harvest: false, produce: false, clean: false, tasks: false, enabled: true, ...flags });
  assert.equal(result.ok, true, result.error);
  f.advance(31000);
}

const MALL_GIFT_CUTOVER = Date.parse('2026-12-05T00:00:00+08:00');
const OLD_GIFT_DAY = Date.parse('2026-12-04T12:00:00+08:00');

const grassRule = { growGrass: true, grassLow: 100, grassTarget: 200, grassSeedDailyGold: 50, grassMaxPlots: 4 };

const canRule = { canEnabled: true, canBucketId: '7003', canRanchId: '11', canStage: 2,
  canDailyMinutes: 5, canReserveMinutes: 1 };

function stockCans(f, seconds = 360) {
  const animal = f.facilities[0].ranch.animals[0];
  Object.assign(animal, { stage: 2, can_feed: true, limited_can_used: false, grow_ready_at_ms: String(f.time() + 300000) });
  const bucket = { id: '7003', count: String(seconds) };
  const stack = { id: '80021', count: '2', uid: '9007199254740997' };
  f.products.push(bucket, stack);
  f.onCan = (method, request) => {
    if (method === 'Use') {
      assert.deepEqual([request.item.id, request.item.uid, request.item.count], [stack.id, stack.uid, '1']);
      stack.count = String(Number(stack.count) - 1);
      bucket.count = String(Number(bucket.count) + 3600);
      return { item: { id: stack.id, uid: stack.uid, count: '1' }, get_items: [{ id: bucket.id, count: '3600' }] };
    }
    assert.deepEqual(request, { targets: [{ ranch_inst_id: '11', animal_inst_id: 7 }], bucket_type: 2 });
    bucket.count = String(Number(bucket.count) - 298);
    animal.can_feed = false;
    return { op_results: [{ facility_inst_id: '11', kind: 1, target_id: '7', costs: [{ id: bucket.id, count: '298' }] }],
      deduct_secs: '298', bucket_remain_secs: bucket.count };
  };
  return { animal, bucket, stack };
}

test('牧场罐头按指定阶段和栏舍加速，实扣秒数入账，旧配置默认关闭且不能从面板直接写', async () => {
  const f = fixture();
  const settings = (await f.service.getAutomation()).data;
  assert.equal(settings.policy.canEnabled, false);
  assert.equal(settings.policy.canRefill, false);
  assert.equal((await f.service.prepare('feedCan', {})).ok, false);
  assert.equal((await f.service.prepare('fillCan', {})).ok, false);
  for (const change of [{ canStage: 0 }, { canStage: 5 }, { canBucketId: '7001' }, { canRanchId: '' },
    { canDailyMinutes: 0 }, { canReserveMinutes: null }, { canReserveMinutes: undefined },
    { canRefill: true, canRefillDailyLimit: 1 }, { canRefill: true, canRefillDailyLimit: 0, canRefillReserve: 0 }]) {
    assert.equal((await f.service.setAutomation({ ...canRule, ...change })).ok, false);
  }
  assert.equal(f.calls.length, 0);
  await setOnlyAutomation(f, canRule);
  const { animal } = stockCans(f);
  const service = f.make();
  assert.equal((await service.getAutomation()).data.policy.canStage, 2);
  const response = await service.automate();
  assert.equal(response.data?.outcome, 'confirmed', JSON.stringify(response));
  assert.equal(response.data.costs[0].count, '298');
  assert.equal((await service.getAutomation()).data.usage['feedCan:7003'], '298');
  assert.equal(f.calls.filter(method => method === 'GetBag').length, 2);
  animal.can_feed = true;
  await service.automate();
  assert.equal(f.writes, 1);
  assert.ok(!f.calls.includes('ShopInfo'));
  f.reconnect(88);
  assert.equal((await service.getAutomation()).data.policy.canEnabled, false);
  await service.automate();
  assert.equal(f.writes, 1);
});

test('牧场罐头先用一件库存，下一次才喂养，跨重建和更换目标仍遵守总上限', async () => {
  const f = fixture();
  f.realScene = true;
  const rule = { ...canRule, canRefill: true, canRefillDailyLimit: 1, canRefillReserve: 1 };
  await setOnlyAutomation(f, rule);
  const { animal, stack, bucket } = stockCans(f, 0);
  const first = await f.service.automate();
  assert.equal(first.data?.outcome, 'confirmed', JSON.stringify(first));
  assert.equal(first.data.action, 'fillCan');
  assert.deepEqual(f.calls, ['PlayerSceneLogin', 'GetBag', 'Use', 'AllCells', 'GetBag', 'PlayerSceneLogin']);
  assert.deepEqual(f.leases, [9]);
  assert.equal(f.writes, 1);
  assert.equal(stack.count, '1');
  const service = f.make();
  assert.equal((await service.getAutomation()).data.usage['fillCan:80021'], '1');
  assert.equal((await service.automate()).data.action, 'feedCan');
  assert.equal(f.writes, 2);
  bucket.count = '0';
  animal.can_feed = true;
  animal.animal_inst_id++;
  stack.id = '80022';
  stack.count = '10';
  await service.setAutomation({ ...(await service.getAutomation()).data.policy, canDailyMinutes: 30 });
  await service.automate();
  assert.equal(f.writes, 2);
});

test('勾选两种罐头后，已用普通罐头的目标可由足额有机桶加速', async () => {
  const f = fixture();
  await setOnlyAutomation(f, { ...canRule, canBucketIds: ['7003', '7004'], canOrdinaryReserveMinutes: 1, canOrganicReserveMinutes: 2 });
  const { animal } = stockCans(f, 900);
  animal.limited_can_used = true;
  const organic = { id: '7004', count: '420' };
  f.products.push(organic);
  f.onCan = (method, request) => {
    assert.equal(method, 'FeedAnimal');
    assert.equal(request.bucket_type, 1);
    organic.count = '122';
    animal.can_feed = false;
    return { op_results: [{ facility_inst_id: '11', kind: 1, target_id: '7', costs: [{ id: '7004', count: '298' }] }],
      deduct_secs: '298', bucket_remain_secs: organic.count };
  };
  const service = f.make();
  const result = await service.automate();
  assert.equal(result.data?.outcome, 'confirmed', JSON.stringify(result));
  assert.equal((await service.getAutomation()).data.usage['feedCan:7004'], '298');
  assert.equal((await service.getAutomation()).data.usage['feedCan:7003'], undefined);
  animal.can_feed = true;
  animal.limited_can_used = false;
  f.advance(31000);
  await service.automate();
  assert.equal(f.writes, 1, '两个桶共用每日加速上限');
});

test('更换罐头不能恢复旧桶授权，旧单桶字段只保留当前允许的种类和下限', async () => {
  const f = fixture();
  await setOnlyAutomation(f, { ...canRule, canRefill: true, canRefillDailyLimit: 1, canBucketIds: ['7004'],
    canOrganicReserveMinutes: 15, canOrganicRefillReserve: 2 });
  const { policy } = (await f.make().getAutomation()).data;
  assert.deepEqual([policy.canBucketId, policy.canReserveMinutes, policy.canRefillReserve], ['7004', 15, 2]);
  for (const canBucketIds of [[], ['7004', '7004'], [7004], '7004', ['7005']])
    assert.equal((await f.service.setAutomation({ ...policy, canBucketIds })).ok, false);
  for (const key of ['canOrganicReserveMinutes', 'canOrganicRefillReserve']) {
    const invalid = { ...policy };
    delete invalid[key];
    assert.equal((await f.service.setAutomation(invalid)).ok, false);
  }
  stockCans(f, 900);
  await f.make().automate();
  assert.equal(f.writes, 0);
});

test('牧草联动按实物启停，达到低水位不会提前停，重启后重读高水位', async () => {
  const f = fixture();
  assert.equal(await f.service.getForagePlan(), null);
  assert.equal(f.calls.length, 0);
  await setOnlyAutomation(f, grassRule);
  f.grass(90);
  assert.equal((await f.service.getForagePlan()).missing, 0);
  f.grass(89);
  f.advance(61000);
  const plan = await f.service.getForagePlan();
  assert.equal(plan.missing, 101);
  f.grass(120);
  f.advance(61000);
  const replacement = f.make();
  assert.equal((await replacement.getForagePlan()).missing, 70);
  f.grass(190);
  f.advance(61000);
  assert.equal((await replacement.getForagePlan()).missing, 0);
  f.grass(100);
  f.advance(61000);
  assert.equal((await replacement.getForagePlan()).missing, 0);
  assert.equal(f.writes, 0);
});

test('收获保护不读取牧场，库存未知或补草中交还巡田，真实静默和已足量时不触发', async () => {
  const f = fixture();
  await setOnlyAutomation(f, grassRule);
  const guard = () => f.service.getForagePlan({ allowRead: false });
  assert.equal((await guard()).deferToPatrol, true);
  assert.equal(f.calls.length, 0);
  f.allow(false);
  assert.equal((await guard()).deferToPatrol, undefined);
  f.allow(true);
  assert.ok((await f.service.getForagePlan()).missing > 0);
  const calls = f.calls.length;
  assert.equal((await guard()).deferToPatrol, true);
  assert.equal(f.calls.length, calls);
  f.grass(200);
  f.service.grassHarvested();
  assert.equal((await f.service.getForagePlan()).missing, 0);
  assert.equal((await guard()).deferToPatrol, undefined);
  f.advance(61000);
  assert.equal((await guard()).deferToPatrol, true);
});

test('牧草预算写前落盘，未知回执跨重启停购，确认未发才退回，切号和暂停不能复用旧计划', async () => {
  const f = fixture();
  await setOnlyAutomation(f, grassRule);
  const plan = await f.service.getForagePlan();
  assert.equal(plan.budget, 50);
  assert.throws(() => plan.reserve(51));
  plan.reserve(40);
  assert.equal((await f.make().getForagePlan()).budget, 0);
  assert.equal((await f.service.getAutomation()).data.forageOrderPending, true);
  plan.settled(false);
  const second = await f.service.getForagePlan();
  assert.equal(second.budget, 50);
  second.reserve(20);
  second.settled(true);
  assert.equal((await f.make().getForagePlan()).budget, 30);
  const third = await f.service.getForagePlan();
  f.allow(false);
  assert.equal(third.check(), false);
  f.allow(true);
  f.reconnect(79);
  assert.throws(() => third.reserve(20));
  assert.equal((await f.service.getForagePlan()).missing, 0);
  f.reconnect(42); f.advance(86400000);
  assert.equal((await f.service.getForagePlan()).budget, 50);
});

test('自种优先于成品牧草购买，收获唤醒已有巡查，半满机器按容量实扣', async () => {
  const f = fixture();
  f.wallNow = f.time;
  f.fillMachine = true;
  f.grass(0);
  await setOnlyAutomation(f, { ...grassRule, smartFeed: true });
  assert.equal((await f.service.automate()).data.skipped, true);
  assert.equal(f.calls.includes('ShopInfo'), false);
  f.grass(120);
  f.service.grassHarvested();
  assert.equal(f.service.schedule().farmAt, f.time() + 3000);
  f.advance(3100);
  const op = await f.service.automate();
  assert.equal(op.data?.outcome, 'confirmed', JSON.stringify(op));
  assert.equal(op.data.costs[0].count, '90');
  assert.equal(f.facilities[1].feed_machine.feed_count, 100);
  assert.equal((await f.service.getForagePlan()).missing, 70);
  assert.equal(f.writes, 1);
});

test('牧草联动拒绝无效水位，未确认机器、无动物、静默补种均不发起购种', async () => {
  const f = fixture();
  for (const value of [{ grassLow: 0 }, { grassTarget: 100 }, { grassMaxPlots: 0 }])
    assert.equal((await f.service.setAutomation({ ...grassRule, ...value })).ok, false);
  await setOnlyAutomation(f, grassRule);
  assert.equal((await f.service.getForagePlan({ allowRead: false })).missing, 0);
  assert.equal(f.calls.length, 0);
  f.facilities[1].feed_machine.feed_count = 0;
  assert.equal((await f.service.getForagePlan()).missing, 0);
  f.facilities[1].feed_machine.status = 1;
  f.facilities[0].ranch.animals = [];
  f.facilities[0].ranch.animal_count = 0;
  assert.equal((await f.service.getForagePlan()).missing, 0);
  assert.equal(f.writes, 0);
});

const marketRule = { marketEnabled: true, marketItemIds: ['80011'], marketDiscount: 80, marketPerItem: 5, marketDungLimit: 19 };

function marketFixture() {
  const f = fixture(true);
  const sec = f.time() / 1000;
  f.cubs.set('7002', 30);
  f.period = { shop_id: '7', present: true, period_day: '20261215', round_index: 2, shop_start_time: sec - 100, shop_end_time: sec + 3600 };
  f.market = { opened: true, present: true, period_day: f.period.period_day, round_index: 2, shelves: [{ shelf_id: 1, shelf_name: '便便特惠' }],
    goods: [{ goods_id: '9007199254740993', item_id: '80011', item_count: '2', shelf_id: 1, slot: 0,
      cost_item_id: '7002', cost_count: '10', discount_price: '8', discount_start_time: sec, discount_end_time: sec + 900,
      limit_count: '4', limit_used: '1', buy_conds: [{ type: '最低等级', params: '2' }] }] };
  return f;
}

test('损坏的集市防重记录禁止新兑换，不重置为可用额度', async () => {
  for (const marketOrders of [null, [], { bad: {} }, 'bad']) {
    const f = marketFixture();
    await setOnlyAutomation(f, marketRule);
    const stored = JSON.parse(fs.readFileSync(f.file, 'utf8'));
    fs.writeFileSync(f.file, JSON.stringify({ ...stored, marketOrders }));
    await f.make().automate();
    assert.equal(f.writes, 0);
    assert.equal(f.calls.includes('RotationBuyGoods'), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.file, 'utf8')).marketOrders, marketOrders);
  }
});

test('集市实时价含折扣边界，按额度和限购截断，原轮次跨重启保留兑换记录', async () => {
  const f = marketFixture();
  f.realScene = true;
  await setOnlyAutomation(f, marketRule);
  assert.equal(f.calls.length, 0);
  const op = await f.service.automate();
  assert.equal(op.data?.outcome, 'confirmed', JSON.stringify(op));
  assert.deepEqual(f.exchange, { goods_id: '9007199254740993', period_day: '20261215', round_index: 2, count: 2 });
  assert.equal(f.cubs.get('7002'), 14);
  assert.equal(op.data.rewards[0].count, '4');
  assert.equal((await f.service.getAutomation()).data.usage['exchange:7002'], '16');
  assert.equal(f.calls.includes('BuyGoods'), false);
  const replacement = f.make();
  f.advance(31000);
  assert.equal((await replacement.getState('market')).data.market.goods[0].held, 'confirmed');
  await replacement.automate();
  f.market.round_index++; f.period.round_index++;
  f.advance(31000);
  await replacement.automate();
  assert.equal(f.writes, 1, '下一轮仍受当日额度约束');
});

test('集市全货架在同轮按商品兑换，跨重启、模式切换仍保留防重和额度', async () => {
  const f = marketFixture();
  const first = f.market.goods[0];
  f.market.shelves.push({ shelf_id: 2, shelf_name: '其他货架' });
  const second = { ...first, goods_id: '202', shelf_id: 2, limit_used: '0',
    discount_price: '0', discount_start_time: '0', discount_end_time: '0' };
  f.market.goods.unshift({ ...first, goods_id: '204', slot: 3 }, { ...first, goods_id: '204', shelf_id: 2, slot: 3 });
  f.market.goods.push(second);
  f.cubs.set('7002', 70);
  f.products.push({ id: '7002', count: '100', expire_time: Math.floor(f.time() / 1000) - 1 },
    { id: '7002', count: '100', is_locked: true });
  const allGoods = { ...marketRule, marketAllGoods: true, marketDiscount: 100, marketPerItem: 99,
    marketDungLimit: 100, marketDungReserve: 33 };
  await setOnlyAutomation(f, allGoods);
  assert.equal((await f.service.automate()).data?.outcome, 'confirmed');
  assert.equal(f.exchange.goods_id, first.goods_id);
  assert.equal(f.exchange.count, 3);
  assert.equal(f.writes, 1);

  f.advance(31000);
  const service = f.make();
  assert.equal((await service.automate()).data?.outcome, 'confirmed');
  assert.deepEqual(f.exchange, { goods_id: '202', period_day: '20261215', round_index: 2, count: 1 });
  assert.equal((await service.getAutomation()).data.usage['exchange:7002'], '34');
  assert.equal(f.cubs.get('7002'), 36);

  f.market.goods.push({ ...first, goods_id: '203', slot: 2, limit_used: '0' });
  await setOnlyAutomation(f, { ...marketRule, marketAllGoods: false, marketDungLimit: 100 });
  assert.equal((await f.make().automate()).data?.skipped, true);
  assert.equal((await service.prepare('exchange', {})).ok, false);
  assert.equal(f.writes, 2);
});

test('旧集市订单没有商品编号时，整轮模式仍拦截同奖励并保留未决记录', async () => {
  const f = marketFixture();
  await setOnlyAutomation(f, { ...marketRule, marketAllGoods: true, marketItemIds: [] });
  const stored = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  const oldOrder = { id: '11111111-1111-1111-1111-111111111111', owner: '42',
    periodDay: f.period.period_day, roundIndex: f.period.round_index, reward: '80011', at: f.time(), outcome: 'unknown' };
  stored.marketOrders = { '42:20261215:2:80011': oldOrder };
  fs.writeFileSync(f.file, JSON.stringify(stored));
  f.market.goods.push({ ...f.market.goods[0], goods_id: '202', slot: 1 });
  const service = f.make();
  assert.equal((await service.automate()).data?.skipped, true);
  assert.deepEqual((await service.getState('market')).data.market.goods.map(card => card.held), ['unknown', 'unknown']);
  assert.equal(f.writes, 0);
  f.reconnect(88);
  assert.equal((await service.getAutomation()).data.policy.marketEnabled, false);
  assert.equal((await service.automate()).data?.skipped, true);
  assert.equal(f.writes, 0);
});

test('集市商品、币种、时间、条件、原价、库存与轮次均复验，未选货币不会代扣', async () => {
  for (const patch of [{ item_id: '80012' }, { cost_item_id: '1007' }, { cost_item_id: '1008' },
    { discount_price: '9' }, { discount_price: '0' }, { limit_used: '4' }, { discount_end_time: 1800000007 },
    { buy_conds: [{ type: '最低等级', params: '999' }] }, { buy_conds: [{ type: '其它条件', params: '1' }] }, { shelf_id: 99 }]) {
    const f = marketFixture();
    Object.assign(f.market.goods[0], patch);
    await setOnlyAutomation(f, marketRule);
    assert.equal((await f.service.automate()).data?.skipped, true, JSON.stringify(patch));
    assert.equal(f.writes, 0);
  }
  const f = marketFixture();
  f.period.present = false;
  await setOnlyAutomation(f, marketRule);
  await f.service.automate();
  assert.equal(f.calls.includes('RotationShopInfo'), false);
  f.period.present = true;
  f.market.round_index++;
  f.advance(31000);
  await f.service.automate();
  assert.equal(f.writes, 0);
});

test('集市读到两张同物品卡按更低折扣选择，金券与松果各有独立授权', async () => {
  for (const id of ['1007', '1008']) {
    const f = marketFixture();
    f.cubs.set('1008', 17);
    f.market.goods.push({ ...f.market.goods[0], goods_id: '202', slot: 1, cost_item_id: id, limit_used: 3, discount_price: '5' });
    await setOnlyAutomation(f, { ...marketRule, marketTicketLimit: 10, marketPineLimit: 12 });
    assert.equal((await f.service.automate()).data.outcome, 'confirmed');
    assert.equal(f.exchange.goods_id, '202');
    assert.equal(f.exchange.count, 1);
    assert.equal((await f.service.getAutomation()).data.usage[`exchange:${id}`], '5');
    f.advance(31000);
    await f.service.automate();
    assert.equal(f.writes, 1);
  }
});

test('全货架订单结果不明仅保留该商品，原单跨重建不重发，其他货架仍受共享预算约束', async () => {
  const f = marketFixture();
  const all = { ...marketRule, marketAllGoods: true, marketItemIds: [], marketDungLimit: 24, marketPerItem: 2 };
  await setOnlyAutomation(f, all);
  f.market.goods.push({ ...f.market.goods[0], goods_id: '202', slot: 1 });
  f.timeout();
  assert.equal((await f.service.automate()).data?.outcome, 'unknown');
  f.timeout(false);
  f.advance(31000);
  const service = f.make();
  assert.equal((await service.automate()).data?.outcome, 'confirmed');
  assert.equal(f.exchange.goods_id, '202');
  assert.equal(f.exchange.count, 1);
  assert.equal((await service.getAutomation()).data.usage['exchange:7002'], '24');
  assert.deepEqual((await service.getState('market')).data.market.goods.map(row => row.held), ['unknown', 'confirmed']);
  f.advance(31000);
  await f.make().automate();
  assert.equal(f.writes, 2);
});

test('全货架最后核价遇到撤权、切号、冻结或商品变化后停止', async () => {
  for (const mode of ['account', 'policy', 'price', 'eligibility', 'wallet', 'closing', 'pause']) {
    const f = marketFixture();
    await setOnlyAutomation(f, { ...marketRule, marketAllGoods: true });
    f.onRead = async method => {
      if (method !== 'RotationShopInfo' || f.calls.filter(x => x === method).length !== 3) return;
      if (mode === 'account') f.reconnect(88);
      if (mode === 'policy') await f.service.setAutomation({ ...marketRule, enabled: false });
      if (mode === 'price') f.market.goods[0].discount_price = '7';
      if (mode === 'eligibility') f.market.goods[0].buy_conds = [{ type: '其他条件', params: '1' }];
      if (mode === 'wallet') f.market.goods[0].cost_item_id = '1008';
      if (mode === 'closing') f.advance(866600);
      if (mode === 'pause') f.allow(false);
    };
    await f.service.automate();
    assert.equal(f.writes, 0, mode);
    assert.equal(Number((await f.make().getAutomation()).data.usage['exchange:7002'] || 0), 0, mode);
  }
});

test('集市下单前最后一读发生改价或换轮，旧授权失效', async () => {
  for (const change of ['price', 'round', 'limit']) {
    const f = marketFixture();
    await setOnlyAutomation(f, marketRule);
    f.onRead = method => {
      if (method !== 'RotationShopInfo' || f.calls.filter(x => x === method).length !== 3) return;
      if (change === 'price') f.market.goods[0].discount_price = '7';
      if (change === 'limit') f.market.goods[0].limit_used = '2';
      if (change === 'round') { f.market.round_index++; f.period.round_index++; }
    };
    await f.service.automate();
    assert.equal(f.writes, 0, change);
    assert.equal((await f.service.getAutomation()).data.usage['exchange:7002'], undefined);
  }
});

test('集市超时、扣费不符或限购及奖励不符时保留本轮额度，不重发也不阻断牧场', async () => {
  for (const failure of ['timeout', 'wallet', 'receipt', 'limit', 'missing_credit']) {
    const f = marketFixture();
    await setOnlyAutomation(f, { ...marketRule, marketDungLimit: 99 });
    if (failure === 'timeout') f.timeout();
    if (failure === 'wallet') f.exchangePrice = 7;
    if (failure === 'receipt') f.mutateReply = reply => ({ ...reply, awards: [] });
    if (failure === 'limit') f.mutateReply = reply => ({ ...reply, card: { ...reply.card, limit_used: 1 } });
    if (failure === 'missing_credit') f.skipMarketCredit = true;
    assert.equal((await f.service.automate()).data?.outcome, 'unknown', failure);
    f.advance(31000);
    const replacement = f.make();
    const state = await replacement.getState('market');
    assert.equal(state.data.market.goods[0].held, 'unknown');
    assert.equal(state.data.lastOperation, null);
    assert.equal((await replacement.automate()).data.skipped, true);
    assert.equal(f.writes, 1);
    assert.equal((await replacement.getAutomation()).data.usage['exchange:7002'], '24');
  }
});

test('集市本地明确未发送时释放预算，禁止手工绕过每日授权与空清单', async () => {
  const f = marketFixture();
  assert.equal((await f.service.prepare('exchange', {})).ok, false);
  for (const bad of [{ marketItemIds: [] }, { marketDungLimit: 0 }, { marketPerItem: 100 }, { marketDiscount: 0 }])
    assert.equal((await f.service.setAutomation({ ...marketRule, ...bad })).ok, false);
  const defaults = (await f.service.getAutomation()).data.policy;
  for (const marketDungReserve of [-1, 0.1, null, '', 1000000001]) {
    const bad = { ...defaults, ...marketRule, marketAllGoods: true, marketDungReserve };
    assert.equal((await f.service.setAutomation(bad)).ok, false);
  }
  await setOnlyAutomation(f, marketRule);
  f.queueFull = true;
  assert.equal((await f.service.automate()).data?.outcome, 'not_sent');
  assert.equal((await f.service.getAutomation()).data.usage['exchange:7002'], '0');
  f.queueFull = false;
  f.advance(31000);
  assert.equal((await f.service.automate()).data?.outcome, 'confirmed');
});

function dailyMallGift(overrides = {}) {
  return { goods_id: '2001', is_free: true, is_available: true, price: { count: '0' },
    reward_items: [{ id: '80021', count: '1' }], purchase_limit: { type: 1, bought_count: '0', limit_count: '1' }, ...overrides };
}

function fiveCanGift(overrides = {}) {
  return dailyMallGift({ reward_items: [{ id: '80021', count: '5' }], ...overrides });
}

test('牧场首页同次进场查询任务和每日礼包，打开页面不领取', async () => {
  const f = fixture(false, OLD_GIFT_DAY);
  f.realScene = true;
  f.mallGoods = [dailyMallGift()];
  const overview = await f.service.getState('overview');
  assert.equal(overview.ok, true, overview.error);
  assert.equal(overview.data.mallGift.status, 'ready');
  assert.equal(overview.data.tasksState, 'known');
  assert.ok(overview.data.animals.length);
  assert.deepEqual(f.calls, ['PlayerSceneLogin', 'GetBag', 'TaskInfo', 'GetMallListBySlotType', 'PlayerSceneLogin']);
  assert.deepEqual(f.mallOpens, [false]);
  assert.equal(f.writes, 0);
});

test('牧场每日礼包手动领取验证槽位、预检、实际回执和当天去重', async () => {
  const f = fixture(false, OLD_GIFT_DAY);
  f.mallGoods = [dailyMallGift()];
  f.keepMallCatalogStale = true;
  f.realScene = true;
  const state = await f.service.getState('mallGift');
  assert.deepEqual(state.data.mallGift, { status: 'ready', reward: { id: '80021', count: '1', name: '无机罐头（1小时）', image: '/game-config/seed_images_named/80021_official.png' } });
  assert.deepEqual(f.mallOpens, [true]);
  const prepared = await f.service.prepare('claimMallGift');
  assert.equal(prepared.ok, true, prepared.error);
  assert.deepEqual(prepared.data.costItems, []);
  assert.equal(f.writes, 0);
  const result = await f.service.execute(prepared.data.id);
  assert.equal(result.data.outcome, 'confirmed');
  assert.equal(result.data.snapshot.mallGift.status, 'claimed');
  assert.deepEqual(result.data.rewards, prepared.data.expectedRewards);
  assert.deepEqual(f.mallOpens, [true, false, false, false]);
  const replacement = f.make();
  assert.equal((await replacement.getState('mallGift')).data.mallGift.status, 'claimed');
  assert.equal((await replacement.execute(prepared.data.id)).data.replayed, true);
  assert.equal((await replacement.prepare('claimMallGift')).code, 'RANCH_STATE_CHANGED');
  assert.equal(f.writes, 1);
  f.advance(86400000);
  f.mallGoods = [fiveCanGift()];
  assert.equal((await replacement.getState('mallGift')).data.mallGift.status, 'ready');
});

test('牧场礼包写前拦截收费、广告、分享、已购和未知配置', async () => {
  const f = fixture(false, OLD_GIFT_DAY);
  for (const override of [
    { goods_id: '2002' }, { is_free: false }, { price: undefined }, { price: { count: '1' } },
    { ad_only: true }, { share_only: true }, { is_owned: true }, { is_available: false },
    { purchase_limit: { type: 4, bought_count: '0', limit_count: '1' } },
    { purchase_limit: { type: 1, bought_count: '0', limit_count: '1', share_only: true } },
    { purchase_limit: { type: 1, bought_count: '1', limit_count: '1' } },
    { reward_items: [{ id: '80021', count: '2' }] },
  ]) {
    f.mallGoods = [dailyMallGift()];
    const prepared = await f.service.prepare('claimMallGift');
    assert.equal(prepared.ok, true);
    const changed = dailyMallGift(override);
    if (override.price === undefined && Object.hasOwn(override, 'price')) delete changed.price;
    f.mallGoods = [changed];
    const result = await f.service.execute(prepared.data.id);
    assert.equal(result.code, 'RANCH_STATE_CHANGED');
  }
  f.mallGoods = [dailyMallGift(), dailyMallGift()];
  assert.equal((await f.service.prepare('claimMallGift')).code, 'RANCH_STATE_CHANGED');
  assert.equal(f.writes, 0);
});

test('牧场礼包严格检查回执，商城限购可确认领取状态但不报告未经证明的到账', async () => {
  const f = fixture(false, OLD_GIFT_DAY);
  f.mallGoods = [dailyMallGift()];
  f.mutateReply = reply => ({ ...reply, success: false });
  const { data: quote } = await f.service.prepare('claimMallGift');
  const { data: result } = await f.service.execute(quote.id);
  assert.equal(result.outcome, 'unknown');
  assert.equal(result.snapshot.mallGift.status, 'claimed');
  assert.equal(result.rewards, undefined);
  const state = await f.make().getState('mallGift');
  assert.equal(state.data.lastOperation.outcome, 'acknowledged');
  assert.deepEqual(state.data.lastOperation.rewards, []);
  assert.equal((await f.make().prepare('claimMallGift')).code, 'RANCH_STATE_CHANGED');
  assert.equal(f.writes, 1);
});

test('超时后只核对商城，同日手工核对可恢复其他操作但不会再发礼包领取', async () => {
  const f = fixture(false, MALL_GIFT_CUTOVER);
  f.mallGoods = [fiveCanGift()];
  f.timeout();
  const prepared = await f.service.prepare('claimMallGift');
  assert.equal(prepared.ok, true, prepared.error);
  const quote = prepared.data;
  assert.equal((await f.service.execute(quote.id)).data.outcome, 'unknown');
  const replacement = f.make();
  await replacement.getState('animals');
  assert.equal((await replacement.acknowledge(quote.id)).code, 'RANCH_REFRESH_REQUIRED');
  const state = await replacement.getState('mallGift');
  assert.equal(state.data.mallGift.status, 'unknown');
  assert.equal((await replacement.acknowledge(quote.id)).data.outcome, 'acknowledged');
  assert.equal((await replacement.prepare('claimMallGift')).code, 'RANCH_STATE_CHANGED');
  assert.equal((await replacement.execute(quote.id)).data.replayed, true);
  assert.equal(f.writes, 1);
});

test('礼包回执超时后自动流程只读，多次查询仍不会再次领取', async () => {
  const f = fixture(false, MALL_GIFT_CUTOVER);
  f.wallNow = f.time;
  f.mallGoods = [fiveCanGift()];
  await setOnlyAutomation(f, { mallGift: true });
  f.timeout();
  assert.equal((await f.service.automate()).data.outcome, 'unknown');
  const replacement = f.make();
  assert.equal(replacement.schedule().farmAt, f.time() + 30_000);
  f.advance(31000);
  assert.equal((await replacement.automate()).data.skipped, true);
  assert.equal((await replacement.getState('mallGift')).data.lastOperation.outcome, 'unknown');
  f.mallGoods[0].purchase_limit.bought_count = '1';
  f.advance(31000);
  assert.equal((await replacement.automate()).data.skipped, true);
  assert.equal((await replacement.getState('mallGift')).data.lastOperation.outcome, 'acknowledged');
  assert.equal(f.writes, 1);
});

test('昨日礼品回执丢失时，新一日后台核对原单并恢复领取', async () => {
  const f = fixture(false, MALL_GIFT_CUTOVER - 31_001);
  f.wallNow = f.time;
  f.mallGoods = [dailyMallGift()];
  await setOnlyAutomation(f, { mallGift: true });
  f.timeout();
  const { data: yesterday } = await f.service.automate();
  assert.equal(yesterday.outcome, 'unknown');
  const service = f.make();
  assert.equal(service.schedule().farmAt, MALL_GIFT_CUTOVER);
  f.advance(1);
  f.timeout(false);
  f.mallGoods = [fiveCanGift()];
  assert.equal((await service.automate()).data.skipped, true);
  assert.equal((await service.execute(yesterday.id)).data.outcome, 'replanned');
  assert.equal(f.writes, 1);
  const { data: today } = await service.automate();
  assert.equal(today.outcome, 'confirmed');
  assert.equal(today.rewards[0].count, '5');
  assert.equal(f.writes, 2);
});

test('牧场礼包跨日重新确认，明确未发出才可在同一天重试', async () => {
  const f = fixture(false, OLD_GIFT_DAY);
  f.mallGoods = [dailyMallGift()];
  const { data: previousDay } = await f.service.prepare('claimMallGift');
  f.correctGameClock(86400000);
  f.mallGoods = [fiveCanGift()];
  const calls = f.calls.length;
  assert.equal((await f.service.execute(previousDay.id)).code, 'RANCH_STATE_CHANGED');
  assert.equal(f.calls.length, calls);
  assert.equal(f.writes, 0);
  const { data: newDay } = await f.service.prepare('claimMallGift');
  f.rejectUnsent = true;
  assert.equal((await f.service.execute(newDay.id)).data.outcome, 'not_sent');
  assert.equal((await f.service.getState('mallGift')).data.mallGift.status, 'ready');
  f.rejectUnsent = false;
  const { data: retry } = await f.service.prepare('claimMallGift');
  assert.equal((await f.service.execute(retry.id)).data.outcome, 'confirmed');
  assert.equal(f.writes, 1);
});

test('自动领取每日礼包默认关闭，尊重账号暂停、手动确认和同日去重', async () => {
  const f = fixture(false, OLD_GIFT_DAY);
  f.mallGoods = [dailyMallGift()];
  assert.equal((await f.service.getAutomation()).data.policy.mallGift, false);
  await setOnlyAutomation(f, {});
  assert.equal((await f.service.automate()).data.skipped, true);
  assert.deepEqual(f.mallOpens, []);
  await setOnlyAutomation(f, { mallGift: true });
  f.allow(false);
  assert.equal((await f.service.automate()).data.skipped, true);
  f.allow(true);
  const manual = await f.service.prepare('claimMallGift');
  assert.equal((await f.service.automate()).data.skipped, true);
  assert.equal(f.writes, 0);
  await f.service.cancel(manual.data.id);
  assert.equal((await f.service.automate()).data.outcome, 'confirmed');
  assert.ok(f.mallOpens.every(value => value === false));
  f.advance(300001);
  const calls = f.mallOpens.length;
  assert.equal((await f.make().automate()).data.skipped, true);
  assert.equal(f.mallOpens.length, calls);
  assert.equal(f.writes, 1);
});

test('北京时间零点切换礼包，按当日目录确认五个罐头并在重载后去重', async () => {
  const f = fixture(false, MALL_GIFT_CUTOVER - 1);
  const reward = { id: '80021', count: '5', name: '无机罐头（1小时）' };
  f.mallGoods = [fiveCanGift()];
  assert.equal((await f.service.getState('mallGift')).data.mallGift.reward.count, '5');
  f.mallGoods = [dailyMallGift()];
  const old = await f.service.prepare('claimMallGift');
  assert.equal(old.data.expectedRewards[0].count, '1');
  assert.equal((await f.service.execute(old.data.id)).data.outcome, 'confirmed');
  f.advance(1);
  assert.equal((await f.make().getState('mallGift')).data.mallGift.status, 'claimed', 'live limit reflects the previous server response');
  f.mallGoods = [fiveCanGift()];
  f.keepMallCatalogStale = true;
  const newService = f.make();
  const gift = (await newService.getState('mallGift')).data.mallGift;
  assert.equal(gift.status, 'ready');
  const { id, count, name } = gift.reward;
  assert.deepEqual({ id, count, name }, reward);
  const quote = await newService.prepare('claimMallGift');
  assert.deepEqual(quote.data.expectedRewards, [gift.reward]);
  assert.equal(quote.data.count, 1);
  assert.equal(f.writes, 1);
  const result = await newService.execute(quote.data.id);
  assert.equal(result.data.outcome, 'confirmed');
  assert.deepEqual(result.data.rewards, [gift.reward]);
  const replacement = f.make();
  assert.equal((await replacement.getState('mallGift')).data.mallGift.status, 'claimed');
  assert.equal((await replacement.execute(quote.data.id)).data.replayed, true);
  assert.equal((await replacement.prepare('claimMallGift')).code, 'RANCH_STATE_CHANGED');
  assert.equal(f.writes, 2);
});

test('新日目录缺失或不匹配不发布奖励，读后变价、变类别或变奖励均不发请求', async () => {
  const f = fixture(false, MALL_GIFT_CUTOVER);
  for (const [catalog, status] of [
    [[], 'unavailable'], [[fiveCanGift({ goods_id: '2002' })], 'unavailable'],
    [[fiveCanGift({ is_available: false })], 'unavailable'],
    [[fiveCanGift(), fiveCanGift()], 'unconfirmed'],
    [[fiveCanGift({ reward_items: [] })], 'unconfirmed'],
    [[fiveCanGift({ reward_items: [{ id: '80021', count: '0' }] })], 'unconfirmed'],
    [[fiveCanGift({ reward_items: [{ id: '80022', count: '5' }] })], 'unconfirmed'],
  ]) {
    f.mallGoods = catalog;
    assert.deepEqual((await f.service.getState('mallGift')).data.mallGift, { status });
    assert.equal((await f.service.prepare('claimMallGift')).code, 'RANCH_STATE_CHANGED');
  }
  for (const changed of [fiveCanGift({ goods_type: 2 }), fiveCanGift({ price: { id: '1007', count: '0' } }), dailyMallGift()]) {
    f.mallGoods = [fiveCanGift()];
    const quote = await f.service.prepare('claimMallGift');
    assert.equal(quote.ok, true, quote.error);
    f.mallGoods = [changed];
    assert.equal((await f.service.execute(quote.data.id)).code, 'RANCH_STATE_CHANGED');
  }
  assert.equal(f.writes, 0);
});

test('跨日读商城或恢复场景都拒绝旧状态，编码期间过零点不会发送', async t => {
  for (const restore of [false, true]) {
    const f = fixture(false, MALL_GIFT_CUTOVER - 1);
    f.mallGoods = [dailyMallGift()];
    if (restore) f.restoreDelayMs = 1;
    else f.onRead = method => { if (method === 'GetMallListBySlotType') f.advance(1); };
    assert.equal((await f.service.getState('mallGift')).code, 'RANCH_STATE_CHANGED');
    assert.equal(f.writes, 0);
  }
  const f = fixture(false, MALL_GIFT_CUTOVER - 1);
  f.mallGoods = [dailyMallGift()];
  const quote = await f.service.prepare('claimMallGift');
  assert.equal(quote.ok, true, quote.error);
  const encode = codec.encode;
  t.mock.method(codec, 'encode', (name, payload) => {
    if (name === codec.ROUTES.claimMallGift.request) f.advance(1);
    return encode(name, payload);
  });
  assert.equal((await f.service.execute(quote.data.id)).data.outcome, 'not_sent');
  assert.equal(f.writes, 0);
  f.mallGoods = [fiveCanGift()];
  assert.equal((await f.make().getState('mallGift')).data.mallGift.status, 'ready');
});

test('新日礼包严格核对单条奖励与限购，异常回执重载后只读核账', async () => {
  const correct = { id: '80021', count: '5' };
  for (const patch of [
    { reward_items: [] }, { reward_items: [{ ...correct, count: '1' }] },
    { reward_items: [{ ...correct, id: '80022' }] }, { reward_items: [correct, correct] },
    { reward_items: [correct, { id: '80022', count: '0' }] },
    { purchase_limit: undefined }, { purchase_limit: { type: 1, limit_count: '2', bought_count: '1' } },
  ]) {
    const f = fixture(false, MALL_GIFT_CUTOVER);
    f.mallGoods = [fiveCanGift()];
    f.mutateReply = reply => ({ ...reply, ...patch });
    const quote = await f.service.prepare('claimMallGift');
    assert.equal(quote.ok, true, quote.error);
    const result = await f.service.execute(quote.data.id);
    assert.equal(result.data.outcome, 'unknown');
    assert.equal(result.data.rewards, undefined);
    const replacement = f.make();
    f.mallGoods = [dailyMallGift({ purchase_limit: f.mallGoods[0].purchase_limit })];
    assert.equal((await replacement.getState('mallGift')).data.lastOperation.outcome, 'unknown');
    f.mallGoods = [fiveCanGift({ purchase_limit: f.mallGoods[0].purchase_limit })];
    const observed = await replacement.getState('mallGift');
    assert.equal(observed.data.lastOperation.outcome, 'acknowledged');
    assert.deepEqual(observed.data.lastOperation.rewards, []);
    assert.equal((await replacement.execute(quote.data.id)).data.replayed, true);
    assert.equal((await replacement.prepare('claimMallGift')).code, 'RANCH_STATE_CHANGED');
    assert.equal(f.writes, 1);
  }
});

test('礼包已到账后恢复场景跨日保留历史回执，清除旧日视图快照', async () => {
  const f = fixture(false, MALL_GIFT_CUTOVER - 1);
  f.mallGoods = [dailyMallGift()];
  const quote = await f.service.prepare('claimMallGift');
  assert.equal(quote.ok, true, quote.error);
  f.restoreDelayMs = 1;
  const { data: result } = await f.service.execute(quote.data.id);
  assert.equal(result.outcome, 'confirmed');
  assert.equal(result.rewards[0].count, '1');
  assert.equal(result.snapshot, null);
  assert.equal(result.refreshRequired, true);
  assert.match(result.message, /日期已切换/);
  assert.equal(f.writes, 1);
  f.restoreDelayMs = 0;
  f.mallGoods = [fiveCanGift()];
  const replacement = f.make();
  assert.equal((await replacement.getState('mallGift')).data.mallGift.reward.count, '5');
  assert.equal((await replacement.execute(quote.data.id)).data.replayed, true);
  assert.equal(f.writes, 1);
});

test('新日自动礼包复查后台遗漏的商店商品，按实时报价领取一次', async () => {
  const f = fixture(false, MALL_GIFT_CUTOVER);
  f.wallNow = f.time;
  f.realScene = true;
  assert.equal((await f.service.getAutomation()).data.policy.mallGift, false);
  await setOnlyAutomation(f, { mallGift: true });
  const { createRanchScheduler } = require('../src/services/ranch-scheduler');
  let alarm = 0;
  const runs = [];
  const scheduler = createRanchScheduler({ now: f.time, ready: () => true, pauseMs: () => 0, farmStrikeDue: () => false,
    read: f.service.schedule, retryMs: () => 3000, cancel: () => { alarm = 0; }, arm: delay => { alarm = f.time() + delay; },
    run: async lane => { const result = await f.service.automate(lane); runs.push(result); return result; }, onError: assert.fail });
  scheduler.start();
  f.advance(alarm - f.time());
  await scheduler.tick();
  assert.equal(f.writes, 0);
  assert.deepEqual(f.mallOpens, [false, true]);
  f.mallGoodsRequireOpen = true;
  f.mallGoods = [dailyMallGift({ goods_id: '2002', name: '每日福利', reward_items: [{ id: '80021', count: '3' }] })];
  f.advance(alarm - f.time());
  await scheduler.tick();
  const result = runs.at(-1);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.data.outcome, 'confirmed');
  assert.deepEqual(result.data.rewards.map(({ id, count }) => ({ id, count })), [{ id: '80021', count: '3' }]);
  assert.equal(alarm, MALL_GIFT_CUTOVER + 86400000);
  f.advance(300001);
  assert.equal((await f.make().automate()).data.skipped, true);
  assert.equal(f.writes, 1);
  assert.equal(f.scene.snapshot().scene, 1);
});

function saleStack(uid, itemId, count, extra = {}) {
  return { uid, id: itemId, count: String(count), show: { sells: [{ id: '1002', count: '5' }] }, ...extra };
}

test('自动出售产物遇到场景预算不足时相同批次只预检一次，窗口后用新报价恢复', async t => {
  const logs = ranchLogs(t);
  for (const [step, stage] of [[1, 'prepare'], [2, 'execute']]) {
    const f = fixture();
    f.wallNow = f.time;
    f.realScene = true;
    f.products.push(saleStack('101', '1060002', 3), saleStack('102', '1060003', 2));
    await setOnlyAutomation(f, { sellProducts: true });
    let reads = 0;
    f.onRead = method => { if (method === 'TaskInfo' && ++reads === step) f.sceneWindowCount = 67; };
    const blocked = await f.service.automate();
    assert.equal(blocked.code, 'RANCH_BUDGET_BUSY');
    const action = () => logs.filter(row => row.meta.event === 'ranch_automation_action');
    const last = action().at(-1);
    const before = action().length;
    f.sceneWindowCount = 0;
    f.products.reverse();
    for (let turn = 0; turn < 5; turn++) {
      f.advance(8000);
      assert.equal((await f.service.automate()).data.skipped, true);
    }
    assert.equal(f.calls.includes('Sell'), false);
    assert.equal(action().length, before);
    assert.equal(last.meta.result, 'not_sent');
    assert.equal(last.meta.failureStage, stage);
    assert.equal(last.meta.reason, 'request_budget');
    assert.equal(f.scene.snapshot().scene, 1);
    const previous = JSON.parse(fs.readFileSync(f.file, 'utf8')).quotes.at(-1);
    f.advance(20001);
    const result = await f.service.automate();
    assert.equal(result.data.outcome, 'confirmed');
    assert.notEqual(result.data.id, previous?.id);
    assert.equal(f.writes, 1);
    assert.equal(action().at(-1).meta.reason, undefined);
    assert.equal(action().at(-1).meta.failureStage, undefined);
  }
});

test('自动出售产物只冷却相同目标，其他动作和新批次仍可继续', async () => {
  for (const change of ['inventory', 'price', 'owner', 'socket', 'policy', 'harvest']) {
    const f = fixture();
    f.wallNow = f.time;
    f.products.push(saleStack('101', '1060002', 3));
    await setOnlyAutomation(f, { sellProducts: true, harvest: change === 'harvest' });
    let reads = 0;
    f.onRead = method => {
      if (method === 'GetBag' && ++reads === 2)
        throw Object.assign(new Error('private'), { isGovernedRejection: true, governedReason: 'budget_total' });
    };
    assert.equal((await f.service.automate()).deferred, true);
    if (change === 'inventory') f.products[0].uid = '111';
    if (change === 'price') f.products[0].show.sells[0].count = '9';
    if (change === 'owner') f.reconnect(88);
    if (change === 'socket') f.reconnect();
    if (change === 'policy') await setOnlyAutomation(f, { sellProducts: true });
    const next = (await f.service.automate()).data;
    assert.equal(next.action, change === 'harvest' ? 'harvest' : 'sell', change);
    assert.equal(next.outcome, 'confirmed');
    assert.equal(f.writes, 1);
  }
});

test('自动出售冷却不受产物与币种展示顺序影响，真实改价重新评估', async () => {
  const f = fixture();
  f.wallNow = f.time;
  const item = saleStack('101', '1060002', 3);
  item.show.sells.push({ id: '1003', count: '6' });
  f.products.push(item, saleStack('102', '1060003', 4));
  await setOnlyAutomation(f, { sellProducts: true });
  f.onRead = method => {
    if (method === 'Sell') throw Object.assign(new Error('private'), { isGovernedRejection: true, governedReason: 'budget_total' });
  };
  assert.equal((await f.service.automate()).data.outcome, 'not_sent');
  f.onRead = undefined;
  item.show.sells.reverse();
  f.products.reverse();
  await f.service.automate();
  assert.equal(f.calls.filter(call => call === 'Sell').length, 1);
  assert.equal(f.writes, 0);
  item.show.sells[0].count = '7';
  assert.equal((await f.service.automate()).data.outcome, 'confirmed');
  assert.equal(f.writes, 1);
});

test('自动出售产物只记录白名单阶段与原因，遵守方法预算恢复时间', async t => {
  const logs = ranchLogs(t);
  const f = fixture();
  f.wallNow = f.time;
  f.products.push(saleStack('101', '1060002', 3));
  await setOnlyAutomation(f, { sellProducts: true });
  f.onRead = method => {
    if (method === 'Sell') throw Object.assign(new Error('private'), { isGovernedRejection: true,
      governedReason: 'budget_method', governedRetryAt: f.time() + 37000, ranchStage: 'private' });
  };
  assert.equal((await f.service.automate()).data.outcome, 'not_sent');
  const { meta } = logs.find(row => row.meta.event === 'ranch_automation_action');
  assert.equal(meta.failureStage, 'dispatch');
  assert.equal(meta.reason, 'budget_method');
  assert.doesNotMatch(JSON.stringify(logs), /private/);
  f.onRead = undefined;
  f.advance(36999);
  assert.equal((await f.service.automate()).data.skipped, true);
  f.advance(1);
  assert.equal((await f.service.automate()).data.outcome, 'confirmed');
  assert.equal(f.writes, 1);
});

test('自动出售产物区分农场优先与预算，矛盾的发送标记保留待核账', async t => {
  const logs = ranchLogs(t);
  const f = fixture();
  f.wallNow = f.time;
  f.products.push(saleStack('101', '1060002', 3));
  await setOnlyAutomation(f, { sellProducts: true });
  let reads = 0;
  f.onRead = method => {
    if (method === 'GetBag' && ++reads === 3)
      throw Object.assign(new Error('private'), { code: 'RANCH_FARM_PRIORITY', isLocalRequestRejection: true, outcome: 'not_sent' });
    if (method === 'Sell') throw Object.assign(new Error('private'), { unknown: true, isGovernedRejection: true, governedReason: 'budget_total' });
  };
  assert.equal((await f.service.automate()).code, 'RANCH_FARM_PRIORITY');
  const actions = () => logs.filter(row => row.meta.event === 'ranch_automation_action');
  assert.equal(actions()[0].meta.reason, 'farm_priority');
  assert.equal(actions()[0].meta.failureStage, 'execute');
  f.advance(8000);
  assert.equal((await f.service.automate()).data.skipped, true);
  f.advance(2000);
  assert.equal((await f.service.automate()).data.outcome, 'unknown');
  assert.equal(actions()[1].meta.reason, undefined);
  assert.equal(actions()[1].meta.failureStage, undefined);
  f.advance(60001);
  await f.service.automate();
  assert.equal(f.calls.filter(method => method === 'Sell').length, 1);
  assert.doesNotMatch(JSON.stringify(logs), /private/);
});

test('upgrade imports a legacy payout before the next preview evicts the oldest quote', async () => {
  const f = fixture();
  f.products.push(saleStack('101', '1060001', 3, { show: { sells: [{ id: '1008', count: '5' }] } }));
  const { data: sale } = await f.service.prepare('sell', { all: true });
  assert.equal((await f.service.execute(sale.id)).data.outcome, 'confirmed');
  for (let i = 0; i < 19; i++) await quoteBuy(f);
  const old = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  assert.equal(old.quotes.length, 20);
  assert.equal(old.quotes[0].id, sale.id);
  delete old.dailyEarnings;
  fs.writeFileSync(f.file, JSON.stringify(old));
  f.service = f.make();
  await quoteBuy(f);
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).quotes.some(row => row.id === sale.id), false);
  assert.equal((await f.make().getState('overview')).data.dailyEarnings.amounts[1008], '15');
  assert.equal(f.writes, 1);
});

test('automatic ranch sale keeps the egg task gap and skips locked or conditionally priced stacks', async () => {
  const f = fixture();
  f.tasks.push({ id: '300006', desc: '出售鸡蛋', progress: '1', total_progress: '3', task_type: 4, is_unlocked: true });
  f.products.push(saleStack('101', '1060001', 6), saleStack('102', '1060002', 3), saleStack('103', '1060001', 4, { is_locked: true }),
    saleStack('104', '1060003', 2, { show: { sells: [{ id: '1002', count: '5' }], sell_cond: [{ type: 'fixture' }] } }));
  await setOnlyAutomation(f, { sellProducts: true });
  const result = await f.service.automate();
  assert.equal(result.ok, true, result.error);
  assert.equal(result.data.outcome, 'confirmed');
  assert.deepEqual(f.products.map(row => row.count), ['2', '0', '4', '2']);
  assert.equal(f.writes, 1);
  assert.equal((await f.service.getAutomation()).data.usage['sell:1060002'], '3');
  f.advance(300001);
  assert.equal((await f.service.automate()).data.skipped, true);
  assert.equal(f.writes, 1);
});

test('automatic sale uses each giant product stack and its current pinecone price while keeping breeding cubs', async () => {
  const f = fixture();
  const quoted = (uid, id, count, price, extra = {}) => saleStack(uid, id, count, {
    show: { sells: [{ id: '1008', count: price }] }, ...extra,
  });
  f.products.push(
    quoted('9007199254740993', '1065002', 2, '11'),
    quoted('9007199254740994', '1065002', 3, '17', { item_detail: { ranch_product: { src_item_id: '1060002', weight_x10: 24 } } }),
    quoted('9007199254740995', '2065002', 1, '84'), quoted('9007199254740996', '1065010', 4, '9'),
    quoted('97', '65002', 1, '5'), quoted('98', '2065002', 2, '84', { is_locked: true }),
  );
  await setOnlyAutomation(f, { sellProducts: true });
  const result = await f.service.automate();
  assert.equal(result.data.outcome, 'confirmed', JSON.stringify(result));
  assert.equal(result.data.completed, 4);
  assert.deepEqual(result.data.rewards.map(row => [row.id, row.count]), [['1008', '193']]);
  assert.equal(result.data.dailyEarnings.amounts['1008'], '193');
  assert.deepEqual(f.products.map(row => row.count), ['0', '0', '0', '0', '1', '2']);
  assert.equal((await f.make().execute(result.data.id)).data.replayed, true);
  assert.equal((await f.make().getState('overview')).data.dailyEarnings.amounts['1008'], '193');
  f.advance(300001);
  assert.equal((await f.service.automate()).data.skipped, true);
  assert.equal(f.writes, 1);
});

test('自动出售重开后跳过原待核批次，用剩余库存保留鸡蛋任务缺口', async () => {
  const f = fixture();
  f.realScene = true;
  const held = saleStack('101', '1060001', 3);
  f.products.push(held);
  await setOnlyAutomation(f, { sellProducts: true });
  f.timeout();
  const lost = (await f.service.automate()).data;
  assert.equal(lost.outcome, 'unknown');
  f.timeout(false);
  f.advance(121000);
  await f.service.getState('tasks');
  assert.equal((await f.service.getOperation(lost.id)).data.outcome, 'replanned');
  f.service = f.make();
  f.advance(301000);
  assert.equal((await f.service.automate()).data.skipped, true);
  assert.equal(f.writes, 1);

  const other = fixture();
  other.reconnect(43);
  other.products.push({ ...held });
  await setOnlyAutomation(other, { sellProducts: true });
  assert.equal((await other.service.automate()).data.outcome, 'confirmed');

  f.tasks.push({ id: '300006', desc: '出售鸡蛋', progress: '1', total_progress: '3', task_type: 4, is_unlocked: true });
  const fresh = saleStack('102', '1060001', 5, { show: { sells: [{ id: '1008', count: '7' }] } });
  const locked = saleStack('103', '1060002', 6, { is_locked: true });
  f.products.push(fresh, locked);
  assert.equal((await f.service.prepare('sell', { all: true })).code, 'RANCH_TARGET_HELD');
  f.advance(301000);
  const resumed = await f.service.automate();
  assert.equal(resumed.data?.outcome, 'confirmed', JSON.stringify(resumed));
  assert.deepEqual(f.products.map(row => row.count), ['3', '2', '6']);
  assert.equal(resumed.data.dailyEarnings.amounts['1008'], '21');
  assert.equal((await f.make().execute(lost.id)).data.outcome, 'replanned');
  assert.equal(f.calls.filter(method => method === 'Sell').length, 2);

  // The egg task can also use the independent stack for its remaining two eggs.
  await setOnlyAutomation(f, { sellProducts: false, eggSale: true });
  f.service = f.make();
  f.beforeWrite(() => { f.tasks[0].progress = '3'; });
  const taskSale = await f.service.automate();
  assert.equal(taskSale.data?.outcome, 'confirmed', JSON.stringify(taskSale));
  assert.deepEqual(f.products.map(row => row.count), ['3', '0', '6']);
  assert.equal(f.calls.filter(method => method === 'Sell').length, 3);
});

test('自动出售重新核对报价，编码期间新增的防重也会阻止发送', async t => {
  const f = fixture();
  f.realScene = true;
  const stack = saleStack('101', '1060002', 3);
  f.products.push(stack);
  await setOnlyAutomation(f, { sellProducts: true });
  const quote = async () => {
    const { SLOTS } = require('../src/services/ranch-policy');
    const { data: { revision } } = await f.service.getAutomation();
    const preview = await f.service.prepare('sell', { autoProducts: true }, revision, SLOTS.findIndex(slot => slot.key === 'sellProducts'));
    assert.ok(preview.ok, preview.error);
    return preview.data.id;
  };
  const stale = await quote();
  stack.show.sells[0].count = '9';
  assert.equal((await f.service.execute(stale)).code, 'RANCH_STATE_CHANGED');
  const fresh = await quote();
  const store = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  (store.autoOperationHolds ||= {}).other = { owner: '43', action: 'sell', keys: ['101'], limits: { 101: '0' } };
  fs.writeFileSync(f.file, JSON.stringify(store));
  const encode = codec.encode;
  t.mock.method(codec, 'encode', (name, payload) => {
    const bytes = encode(name, payload);
    if (name === codec.ROUTES.sell.request) {
      const ledger = JSON.parse(fs.readFileSync(f.file, 'utf8'));
      ledger.autoOperationHolds.own = { owner: '42', action: 'sell', keys: ['101'], limits: { 101: '0' } };
      fs.writeFileSync(f.file, JSON.stringify(ledger));
    }
    return bytes;
  });
  assert.equal((await f.service.execute(fresh)).data.outcome, 'not_sent');
  assert.equal(f.calls.includes('Sell'), false);
  assert.equal(stack.count, '3');
  assert.equal((await f.make().getAutomation()).data.usage['sell:1060002'], '0');
});

test('manual confirmation owns sales and a confirmed harvest schedules an earlier product sale', async () => {
  const f = fixture();
  await setOnlyAutomation(f, { harvest: true, sellProducts: true });
  f.beforeWrite(() => {
    if (f.writes === 0) f.products.push(saleStack('101', '1065002', 3));
  });
  assert.equal((await f.service.automate()).data.action, 'harvest');
  const manual = await f.service.prepare('sell', { all: true });
  assert.equal(manual.ok, true, manual.error);
  f.advance(31000);
  assert.equal((await f.service.automate()).data.action, 'harvest');
  assert.equal(f.products[0].count, '3');
  assert.equal(f.calls.includes('Sell'), false);
  assert.equal((await f.service.cancel(manual.data.id)).data.cancelled, true);
  f.advance(300001);
  const result = await f.service.automate();
  assert.equal(result.data.action, 'sell');
  assert.equal(result.data.outcome, 'confirmed');
  assert.equal(f.products[0].count, '0');
});

test('the egg task owns its current gap before the surplus sale while both rules are enabled', async () => {
  const f = fixture();
  const task = { id: '300006', desc: '出售鸡蛋', progress: '1', total_progress: '3', task_type: 4, is_unlocked: true };
  f.tasks.push(task);
  f.products.push(saleStack('101', '1060001', 6), saleStack('102', '1060002', 3));
  await setOnlyAutomation(f, { eggSale: true, sellProducts: true });
  f.beforeWrite(() => { task.progress = '3'; });
  const taskSale = await f.service.automate();
  assert.equal(taskSale.data.label, '出售鸡蛋任务');
  assert.equal(taskSale.data.outcome, 'confirmed');
  assert.deepEqual(f.products.map(row => row.count), ['4', '3']);
  f.advance(300001);
  const surplusSale = await f.service.automate();
  assert.equal(surplusSale.data.label, '出售可售产物');
  assert.equal(surplusSale.data.outcome, 'confirmed');
  assert.deepEqual(f.products.map(row => row.count), ['0', '0']);
  assert.equal(f.writes, 2);
});

test('only the matching shared turn can clean a friend or collect their produce', async () => {
  const f = fixture();
  f.realScene = true;
  f.friendHosts.push('74');
  f.friendRoster.push(flaggedFriend('73'), flaggedFriend('74'), { gid: '42' }, { gid: '75' }, { gid: null });
  f.blockedFriends.push('75');
  f.friendRanches.push({ ranch_inst_id: '51', shelves: [
    { slot_index: 0, can_steal: true, lots: [{ item_id: '1060001', can_steal: true, remain_num: '2' }] },
  ], hazards: [{ hazard_id: '2', owner: '50', hazard_type: 1 }] });
  await setOnlyAutomation(f, { friendSteal: true, friendClean: true, harvest: true, produce: true, clean: true, tasks: true, intervalMinutes: 2 });
  f.friendQuiet = true;
  assert.equal(f.service.schedule().steal, true);
  assert.equal((await f.service.automate('help')).data.skipped, true);
  assert.equal((await f.service.automate('steal')).data.skipped, true);
  assert.equal((await f.service.automate()).data.action, 'harvest');
  assert.deepEqual(f.friendVisits, []);
  f.calls.length = 0;
  f.friendQuiet = false;
  f.advance(30000);
  for (const gid of ['73', '74']) {
    for (const [lane, action, method] of [['help', 'cleanFriend', 'CleanAllRanch'], ['steal', 'stealFriend', 'StealProduce']]) {
      const before = f.calls.length;
      const result = await f.service.automate(lane);
      assert.equal(result.ok, true, result.error);
      assert.deepEqual([result.data.action, result.data.friendGid, result.data.outcome], [action, gid, 'confirmed']);
      assert.deepEqual(f.calls.slice(before), ['PlayerSceneLogin', 'EnterHomestead', 'GetRanchDetail',
        method, 'LeaveHomestead', 'PlayerSceneLogin']);
      assert.equal(f.scene.snapshot().scene, 1);
      f.advance(1001);
    }
    if (gid === '73') assert.equal((await f.service.automate('farm')).data.action, 'produce');
  }
  assert.deepEqual(f.friendVisits, ['73', '73', '74', '74']);
  assert.equal(f.writes, 6);
});

test('own slots follow irregular shared farm turns even with legacy private clocks on disk', async () => {
  const f = fixture();
  Object.assign(f.facilities[0].ranch.animals[0], { can_harvest: false, can_deliver: false });
  await setOnlyAutomation(f, { harvest: true, produce: true, clean: true, tasks: true, eggSale: true,
    sellProducts: true, stockCoop: true, stockShed: true, buyMissingCubs: false, intervalMinutes: 2 });
  const legacy = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  Object.assign(legacy.automation, { nextAt: f.time() + 86_400_000, friendNextAt: f.time() + 86_400_000 });
  legacy.automation.policy.intervalMinutes = 60;
  fs.writeFileSync(f.file, JSON.stringify(legacy));
  f.service = f.make();
  for (const [cursor, delay] of [[11, 32000], [12, 8900], [1, 410000], [2, 14000], [3, 33000], [4, 19000], [8, 12000], [9, 16000]]) {
    const before = f.calls.length;
    await f.service.automate('help');
    await f.service.automate('steal');
    assert.equal(f.calls.length, before);
    f.advance(delay);
    assert.equal((await f.service.automate('farm')).data.skipped, true);
    const { data } = await f.service.getAutomation();
    assert.equal(data.cursor, cursor);
    assert.ok(f.calls.length > before);
    assert.equal(data.nextAt, undefined);
    assert.equal(data.friendNextAt, undefined);
    assert.equal(data.policy.intervalMinutes, undefined);
    assert.equal(f.service.schedule().farmAt, Infinity);
  }
  assert.equal(f.writes, 0);
});

test('automatic friend ranch keeps prepared manual work and a newly blacklisted target from dispatching', async () => {
  const f = fixture();
  f.friendRoster.push(flaggedFriend('73'));
  f.friendRanches.push({ ranch_inst_id: '51', shelves: [
    { slot_index: 0, can_steal: true, lots: [{ item_id: '1060001', can_steal: true, remain_num: '2' }] },
  ] });
  await setOnlyAutomation(f, { friendSteal: true });
  const manual = await f.service.prepare('stealFriend', { hostGid: '73' });
  assert.equal(manual.ok, true);
  assert.equal(f.service.schedule().stealAt, Infinity);
  const before = f.calls.length;
  assert.equal((await f.service.automate('steal')).data.skipped, true);
  assert.equal(f.calls.length, before);
  await f.service.cancel(manual.data.id);
  assert.ok(Number.isFinite(f.service.schedule().stealAt));
  f.onRead = method => {
    if (method === 'GetRanchDetail') f.blockedFriends.push('73');
  };
  assert.equal((await f.service.automate('steal')).code, 'RANCH_AUTOMATION_PAUSED');
  assert.equal(f.writes, 0);
});

test('handbook care visits one real scene, prefers an eligible duck, and verifies the actor and quota in the receipt', async () => {
  const f = fixture();
  f.realScene = true;
  f.friendRoster.push({ gid: '73' });
  f.friendRanches.push({ ranch_inst_id: '51', husbandry_type: 1, animals: [
    { animal_inst_id: 2, animal_id: '60001', ranch_inst_id: '51', mutation: { strokable: true } },
    { animal_inst_id: 3, animal_id: '60002', ranch_inst_id: '51', mutation: { strokable: true } },
  ] });
  assert.equal((await f.service.prepare('careFriend', { hostGid: '73' })).code, 'RANCH_INVALID_ARGUMENT');
  const result = await f.service.runFriendTask('careFriend', 0, () => true);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.data.outcome, 'confirmed');
  assert.deepEqual(f.friendRanches[0].animals[1].mutation.stroked_gids, ['42']);
  assert.deepEqual(f.calls, ['PlayerSceneLogin', 'EnterHomestead', 'GetRanchDetail', 'GetRanchOpTimes',
    'StrokeAnimal', 'LeaveHomestead', 'PlayerSceneLogin']);
  assert.equal(f.scene.snapshot().scene, 1);
});

test('handbook stocking obeys the task gap, uses inventory, and leaves the payment shop untouched', async () => {
  const f = fixture();
  f.realScene = true;
  f.cubs.set('60001', 3);
  const result = await f.service.runOwnTask('stockAnimals', 2, () => true);
  assert.equal(result.data.outcome, 'confirmed', result.data.message);
  assert.equal(result.data.completed, 2);
  assert.equal(f.cubs.get('60001'), 1);
  assert.equal(f.calls.includes('ShopInfo'), false);
  assert.equal(f.scene.snapshot().scene, 1);
});

test('fresh ranch roster evidence prioritizes a steal target without visiting unconfirmed friends', async () => {
  for (const age of [1000, 120000]) {
    const f = fixture();
    f.friendHosts.push('74');
    f.friendRoster.push(
      { gid: '73' },
      { gid: '74', ranchSummary: { observedAt: Date.now() - age, canSteal: true } },
    );
    f.friendRanches.push({ ranch_inst_id: '51', husbandry_type: 1, shelves: [
      { slot_index: 0, can_steal: true, lots: [{ item_id: '1060001', can_steal: true, remain_num: '2' }] },
    ] });
    const result = await f.service.runFriendTask('stealFriend', 0, () => true);
    assert.equal(result.data.outcome, age === 1000 ? 'confirmed' : 'no_target', result.error);
    assert.deepEqual(f.friendVisits, age === 1000 ? ['74'] : []);
  }
});

function flaggedFriend(gid) {
  return { gid, ranchSummary: { observedAt: Date.now(), canSteal: true, canHelp: true } };
}

function friendRotationFixture() {
  const f = fixture();
  f.realScene = true;
  f.friendHosts.push('74', '75');
  f.friendRoster.push(...f.friendHosts.map(gid => ({ gid })));
  f.refreshHints = () => {
    for (const index of [0, 2]) {
      f.friendRoster[index].ranchSummary = { observedAt: Date.now(), canSteal: true };
    }
  };
  return f;
}

test('fresh flagged friends rotate across service replacement and deferrals', async () => {
  const f = friendRotationFixture();
  await setOnlyAutomation(f, { friendSteal: true, intervalMinutes: 2 });
  for (const expected of [['73'], ['73', '75']]) {
    f.refreshHints();
    assert.equal((await f.service.automate('steal')).data.skipped, true);
    assert.deepEqual(f.friendVisits, expected);
    assert.equal(f.scene.snapshot().scene, 1);
    f.advance(120000);
  }

  f.service = f.make();
  f.refreshHints();
  f.farmPriority = true;
  assert.equal((await f.service.automate('steal')).code, 'RANCH_FARM_PRIORITY');
  f.advance(30000);
  f.farmPriority = false;
  f.sceneWindowCount = 66;
  assert.equal((await f.service.automate('steal')).code, 'RANCH_BUDGET_BUSY');
  assert.deepEqual(f.friendVisits, ['73', '75']);
  assert.equal(f.scene.snapshot().scene, 1);
  f.advance(30000);
  f.sceneWindowCount = 0;
  f.refreshHints();
  assert.equal((await f.service.automate('steal')).data.skipped, true);
  assert.deepEqual(f.friendVisits, ['73', '75', '73']);
  const { data } = await f.service.getAutomation();
  assert.equal(data.friendCursor, 1);
  assert.equal(data.friendRotationPending, false);
  assert.deepEqual(f.leases, [8, 8, 8, 8, 8]);
  assert.equal(f.scene.snapshot().scene, 1);

  const calls = f.calls.length;
  f.blockedFriends.push(...f.friendHosts);
  f.advance(120000);
  assert.equal((await f.service.automate('steal')).data.skipped, true);
  f.blockedFriends.length = 0;
  assert.equal((await f.service.setAutomation({ ...data.policy, enabled: false })).ok, true);
  f.advance(120000);
  assert.equal((await f.service.automate('steal')).data.skipped, true);
  assert.equal(f.calls.length, calls);
  assert.equal(f.writes, 0);
});

test('legacy and non-boolean friend rotation state still allow a priority visit', async () => {
  for (const value of [undefined, 'true', 1]) {
    const f = friendRotationFixture();
    await setOnlyAutomation(f, { friendSteal: true });
    const record = JSON.parse(fs.readFileSync(f.file, 'utf8'));
    delete record.automation.friendCursors; // stored by the previous single-cursor version
    record.automation.friendCursor = 1;
    record.automation.friendRotationPending = value;
    fs.writeFileSync(f.file, JSON.stringify(record));
    f.refreshHints();
    assert.equal((await f.make().automate('steal')).ok, true);
    assert.deepEqual(f.friendVisits, ['75']);
    assert.equal(f.scene.snapshot().scene, 1);
    assert.equal(f.writes, 0);
  }
});

test('friend rotation ignores obsolete pending visits and preserves newer policy revisions', async () => {
  const f = friendRotationFixture();
  await setOnlyAutomation(f, { friendSteal: true, intervalMinutes: 2 });
  const record = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  delete record.automation.friendCursors;
  record.automation.friendCursor = 1;
  record.automation.friendRotationPending = true;
  fs.writeFileSync(f.file, JSON.stringify(record));
  f.refreshHints();
  f.onRead = async method => {
    if (method !== 'GetRanchDetail') return;
    f.onRead = undefined;
    const { data: { policy } } = await f.service.getAutomation();
    assert.equal((await f.service.setAutomation({ ...policy, friendClean: true })).ok, true);
  };
  assert.equal((await f.service.automate('steal')).ok, true);
  assert.deepEqual(f.friendVisits, ['75']);
  const { data: updated } = await f.service.getAutomation();
  assert.equal(updated.friendCursor, 1);
  assert.equal(updated.friendRotationPending, true);
  f.advance(31000);
  f.onRead = method => {
    if (method === 'GetRanchDetail') throw new Error('synthetic detail failure');
  };
  assert.equal((await f.service.automate('steal')).failureStage, 'friendDetail');
  const { data: afterFailure } = await f.service.getAutomation();
  assert.deepEqual(f.friendVisits, ['75', '73'], 'the first detail already ruled out the stale summary for 75');
  assert.equal(afterFailure.friendCursor, 1);
  assert.equal(afterFailure.friendRotationPending, false);
  f.advance(180000);
  f.onRead = undefined;
  f.tourist = true;
  assert.equal((await f.service.automate('steal')).data.skipped, true);
  assert.deepEqual(f.friendVisits, ['75', '73', '74']);
  assert.equal((await f.service.getAutomation()).data.friendCursor, 2);
  assert.equal(f.scene.snapshot().scene, 1);
  assert.equal(f.writes, 0);
});

test('an empty shelf allows help and a failed help roster is attributed only to cleaning', async t => {
  const records = ranchLogs(t);
  const f = fixture();
  f.friendRoster.push({ ...flaggedFriend('73'), name: '测试好友' });
  f.friendRanches.push({ ranch_inst_id: '51', hazards: [{ hazard_id: '2', owner: '50', hazard_type: 1 }] });
  await setOnlyAutomation(f, { friendSteal: true, friendClean: true, intervalMinutes: 2 });
  f.rosterError = new Error('upstream fixture');
  assert.equal((await f.service.automate('help')).failureStage, 'friendRoster');
  assert.deepEqual(f.calls, []);
  assert.deepEqual(records.filter(row => row.meta.reason === 'read_failed').map(row => [row.meta.action, row.meta.failureStage]),
    [['cleanFriend', 'friendRoster']]);
  f.rosterError = null;
  f.advance(120001);
  const scan = await f.service.automate('help');
  assert.equal(scan.data.action, 'cleanFriend');
  assert.equal(scan.data.outcome, 'confirmed');
  assert.equal(f.calls.includes('StealProduce'), false);
  assert.equal(records.some(row => row.meta.action === 'stealFriend'), false);
  f.advance(1000);
  assert.equal((await f.service.automate('steal')).data.skipped, true);
  assert.ok(records.some(row => row.meta.action === 'stealFriend' && row.meta.reason === 'no_friend_targets'));
  assert.ok(records.some(row => row.meta.action === 'cleanFriend' && row.meta.result === 'confirmed'));
});

test('empty friend shelf checks stay read-only and are coalesced across a real collection', async t => {
  const records = ranchLogs(t);
  const f = fixture();
  f.wallNow = f.time;
  f.friendHosts.push('74', '75');
  f.friendRoster.push(...f.friendHosts.map(gid => ({ gid, name: `好友 ${gid}`,
    ranchSummary: { canSteal: true, observedAt: f.time() } })));
  f.onRead = method => {
    if (method === 'GetRanchDetail') f.friendRanches.splice(0, f.friendRanches.length, { ranch_inst_id: '51',
      shelves: f.friendVisits.at(-1) === '74' ? [{ slot_index: 0, can_steal: true,
        lots: [{ item_id: '1060001', can_steal: true, remain_num: '2' }] }] : [] });
  };
  await setOnlyAutomation(f, { friendSteal: true });
  for (let i = 0; i < 3; i++) { f.advance(5000); await f.service.automate('steal'); }
  assert.deepEqual(f.friendVisits, ['73', '74', '75']);
  assert.equal(f.calls.filter(method => method === 'StealProduce').length, 1);
  const empty = records.filter(row => row.meta.reason === 'no_friend_targets');
  assert.equal(empty.length, 1);
  assert.equal(empty[0].meta.logKind, 'query');
  assert.match(empty[0].message, /^好友牧场巡查/);
  assert.doesNotMatch(empty[0].message, /自动偷取|好友 73|好友 75/);
  assert.equal(records.filter(row => row.meta.logKind === 'action' && row.meta.result === 'confirmed').length, 1);
});

test('friend patrol keeps its candidate during priority deferral and automatically checks a lost receipt', async () => {
  const f = fixture();
  f.realScene = true;
  f.friendHosts.push('74');
  f.friendRoster.push(flaggedFriend('73'), flaggedFriend('74'));
  f.friendRanches.push({ ranch_inst_id: '51', shelves: [
    { slot_index: 0, can_steal: true, lots: [{ item_id: '1060001', can_steal: true, remain_num: '2' }] },
  ], hazards: [{ hazard_id: '2', owner: '50', hazard_type: 1 }] });
  await setOnlyAutomation(f, { friendSteal: true, friendClean: true });
  f.farmPriority = true;
  assert.equal((await f.service.automate('steal')).code, 'RANCH_FARM_PRIORITY');
  assert.deepEqual(f.calls, []);
  f.advance(30001);
  f.farmPriority = false;
  f.timeout();
  const result = (await f.service.automate('steal')).data;
  assert.equal(result.outcome, 'reconciled');
  assert.equal(result.shelfReview.guarded, 1);
  assert.deepEqual(result.rewards || [], []);
  assert.deepEqual(f.friendVisits, ['73']);
  assert.equal(f.calls.includes('CleanAllRanch'), false);
  assert.equal(f.scene.snapshot().scene, 1);
  f.advance(300001);
  assert.equal((await f.make().automate()).data.skipped, true);
  assert.equal(f.writes, 1);
});

test('friend ranch verifies visit identity, previews available targets and confirms each write once', async () => {
  const f = fixture();
  f.friendRanches.push({ ranch_inst_id: '51', shelves: [
    { slot_index: 0, can_steal: true, lots: [{ item_id: '1060001', can_steal: true, remain_num: '2' }] },
    { slot_index: 1, can_steal: true, lots: [{ item_id: '1060002', can_steal: true, remain_num: '2', stealers: ['42'] }] },
  ], hazards: [{ hazard_id: '2', owner: '50', hazard_type: 1 }, { hazard_id: '3', owner: '42', hazard_type: 1 }] });
  const friend = await f.service.getFriend('73');
  assert.equal(friend.ok, true, friend.error);
  assert.deepEqual([friend.data.stealCount, friend.data.cleanCount], [1, 1]);
  assert.deepEqual(f.calls, ['EnterHomestead', 'GetRanchDetail', 'LeaveHomestead']);
  for (const action of ['stealFriend', 'cleanFriend']) {
    const before = f.writes;
    const quote = await f.service.prepare(action, { hostGid: '73' });
    assert.equal(quote.ok, true, quote.error);
    assert.equal(f.writes, before);
    const result = await f.service.execute(quote.data.id);
    assert.equal(result.data.outcome, 'confirmed', result.data.message);
    assert.equal(result.data.completed, 1);
    assert.equal(f.writes, before + 1);
    assert.equal(f.calls.at(-1), 'LeaveHomestead');
    assert.equal((await f.service.execute(quote.data.id)).data.replayed, true);
    assert.equal(f.writes, before + 1);
  }
  f.tourist = true;
  assert.equal((await f.service.getFriend('73')).code, 'RANCH_FRIEND_UNAVAILABLE');
  assert.deepEqual(f.calls.slice(-2), ['EnterHomestead', 'LeaveHomestead']);
  f.tourist = false;
  f.friendRanches[0].ranch_inst_id = '91';
  assert.equal((await f.service.getFriend('73')).code, 'RANCH_RESPONSE_MISMATCH');
  assert.equal(f.calls.at(-1), 'LeaveHomestead');
  assert.equal((await f.service.prepare('stealFriend', { hostGid: '42' })).code, 'RANCH_INVALID_ARGUMENT');
  assert.equal(f.writes, 2);
});

test('friend cleanup confirms every valid receipt row in the requested facility, even when hazards changed', async () => {
  const f = fixture();
  f.friendRanches.push({ ranch_inst_id: '51', hazards: [{ hazard_id: '2', owner: '50', hazard_type: 1 }] });
  const { data: quote } = await f.service.prepare('cleanFriend', { hostGid: '73' });
  f.mutateReply = reply => ({ ...reply, op_results: [
    ...reply.op_results, { facility_inst_id: '51', kind: 3, target_id: '4', rewards: [{ id: '1102', count: '0' }] },
  ] });
  const { data: result } = await f.service.execute(quote.id);
  assert.equal(result.outcome, 'confirmed');
  assert.equal(result.completed, 2);
  assert.equal(result.requested, 1);
  assert.deepEqual(result.rewards, []);
  assert.equal(f.writes, 1);
});

test('friend cleaning credits the actor without a home snapshot, including after restart and across account switches', async () => {
  const f = fixture();
  f.friendRanches.push({ ranch_inst_id: '51', hazards: [{ hazard_id: '2', owner: '50', hazard_type: 1 }] });
  const { data: quote } = await f.service.prepare('cleanFriend', { hostGid: '73' });
  f.mutateReply = reply => ({ ...reply, op_results: [{ ...reply.op_results[0], rewards: [{ id: '7002', count: '2' }] }] });
  const { data: result } = await f.service.execute(quote.id);
  assert.equal(result.outcome, 'confirmed');
  assert.equal(result.snapshot, null);
  assert.equal(result.dailyEarnings.amounts[7002], '2');
  const callCount = f.calls.length;
  assert.deepEqual(f.service.currentDailyEarnings(), result.dailyEarnings);
  assert.equal(f.calls.length, callCount);
  const restarted = f.make();
  assert.equal((await restarted.getState('overview')).data.dailyEarnings.amounts[7002], '2');
  f.reconnect(73);
  assert.equal((await restarted.getState('overview')).data.dailyEarnings.amounts[7002], '0');
  assert.equal(f.writes, 1);
});

test('friend cleanup rechecks a durable uncertain result after restart and resumes without repeating the request', async () => {
  const f = fixture();
  f.realScene = true;
  const room = { ranch_inst_id: '51', hazards: [{ hazard_id: '2', owner: '50', hazard_type: 1 }] };
  f.friendRanches.push(room);
  const { data: quote } = await f.service.prepare('cleanFriend', { hostGid: '73' });
  f.mutateReply = reply => ({ ...reply, op_results: [{ ...reply.op_results[0], facility_inst_id: '99' }] });
  assert.equal((await f.service.execute(quote.id)).data.outcome, 'unknown');
  assert.equal((await f.service.acknowledge(quote.id)).code, 'RANCH_AUTO_RECONCILING');
  f.service = f.make();
  f.advance(30001);
  await f.service.automate();
  assert.equal((await f.service.getCleanOperation(quote.id)).data.outcome, 'unknown');
  f.friendRanches.length = 0;
  f.advance(30001);
  await f.service.automate();
  assert.equal((await f.service.getCleanOperation(quote.id)).data.outcome, 'unknown', 'a missing facility cannot prove removal');
  room.hazards = [{ hazard_id: '4', owner: '50', hazard_type: 1 }];
  f.friendRanches.push(room);
  f.advance(30001);
  await f.service.automate();
  const { data: outcome } = await f.service.getCleanOperation(quote.id);
  assert.equal(outcome.outcome, 'acknowledged');
  assert.equal(outcome.completed, 0);
  assert.deepEqual(outcome.rewards, []);
  assert.equal((await f.service.execute(quote.id)).data.replayed, true);
  assert.equal(f.writes, 1);
  assert.equal(f.scene.snapshot().scene, 1);
});

async function unknownClean(f) {
  f.realScene = true;
  f.friendRanches.push({ ranch_inst_id: '51', hazards: [{ hazard_id: '2', owner: '50', hazard_type: 1 }] });
  const { data: quote } = await f.service.prepare('cleanFriend', { hostGid: '73' });
  f.timeout();
  const result = await f.service.execute(quote.id);
  assert.equal(result.data.outcome, 'unknown');
  return quote.id;
}

for (const failFinal of [false, true]) {
  test(`friend cleanup admits exactly four spaced checks and persists the cap (${failFinal ? 'final read failure' : 'targets remain'})`, async () => {
    const f = fixture();
    const id = await unknownClean(f);
    const visits = f.friendVisits.length;
    for (const [index, delay] of [30000, 30000, 30000, 300000].entries()) {
      f.advance(delay - 1);
      assert.equal((await f.service.automate()).ok, true);
      assert.equal(f.friendVisits.length, visits + index);
      f.advance(1);
      if (index === 3 && failFinal) f.onRead = method => {
        if (method === 'GetRanchDetail') throw new Error('synthetic detail failure');
      };
      assert.equal((await f.service.automate()).ok, !(index === 3 && failFinal));
      assert.equal(f.friendVisits.length, visits + index + 1);
    }
    f.onRead = undefined;
    f.service = f.make();
    for (const delay of [30000, 300000, 900000]) {
      f.advance(delay);
      assert.equal((await f.service.automate()).ok, true);
    }
    assert.equal(f.friendVisits.length, visits + 4, 'the former five-minute loop must stop');
    const { data } = await f.service.getCleanOperation(id);
    assert.equal(data.cleanReview, 'deferred');
    assert.equal(data.outcome, 'unknown');
    assert.equal(data.completed, 0);
    assert.deepEqual(data.rewards, []);
    assert.equal((await f.service.getState()).data.lastOperation.cleanReview, 'deferred');
    assert.equal((await f.service.acknowledge(id)).ok, false);
    assert.equal((await f.service.execute(id)).data.replayed, true);
    assert.equal(f.writes, 1);
  });
}

test('the fourth clean check is booked durably before it can finish', async () => {
  const f = fixture();
  const id = await unknownClean(f);
  for (const delay of [30000, 30000, 30000]) {
    f.advance(delay);
    await f.service.automate();
  }
  f.advance(300000);
  f.friendQuiet = true;
  const visits = f.friendVisits.length;
  assert.equal((await f.service.automate()).ok, true);
  assert.equal(f.friendVisits.length, visits);
  f.friendQuiet = false;
  f.blockedFriends.push('73');
  assert.equal((await f.service.automate()).ok, true);
  assert.equal(f.friendVisits.length, visits);
  f.blockedFriends.length = 0;

  let release;
  let notify;
  const blocked = new Promise(resolve => { release = resolve; });
  const reading = new Promise(resolve => { notify = resolve; });
  f.onRead = method => {
    if (method === 'GetRanchDetail') { notify(); return blocked; }
  };
  const finalCheck = f.service.automate();
  await reading;
  try {
    assert.equal((await f.service.getCleanOperation(id)).data.cleanReview, 'checking');
    assert.equal((await f.service.acknowledge(id)).code, 'RANCH_AUTO_RECONCILING');
    const replacement = f.make();
    assert.equal((await replacement.getCleanOperation(id)).data.cleanReview, 'checking');
    f.advance(300000);
    assert.equal((await replacement.automate()).ok, true);
    assert.equal(f.friendVisits.length, visits + 1);
    assert.equal((await replacement.getCleanOperation(id)).data.cleanReview, 'deferred');
  } finally {
    release();
    await finalCheck;
  }
});

test('a deferred friend cleanup waits for complete evidence in the current restored scene', async () => {
  const f = fixture();
  f.friendFacilityIds.push('52');
  f.cleanFacilityIds.push('52');
  const second = { ranch_inst_id: '52', hazards: [{ hazard_id: '3', owner: '50', hazard_type: 1 }] };
  f.friendRanches.push(second);
  f.cleanFacilityIds.reverse();
  const id = await unknownClean(f);
  for (const delay of [30000, 30000, 30000, 300000]) {
    f.advance(delay);
    await f.service.automate();
  }
  const receipt = () => f.service.getCleanOperation(id);
  const assertDeferred = async () => {
    assert.equal((await receipt()).data.cleanReview, 'deferred');
    assert.equal((await f.service.acknowledge(id)).ok, false);
  };
  await assertDeferred();
  const original = f.friendRanches.find(row => row.ranch_inst_id === '51');
  original.hazards = [];
  second.hazards = [];
  f.friendHosts.push('74');
  assert.equal((await f.service.getFriend('74')).ok, true);
  await assertDeferred();
  f.friendRanches.splice(f.friendRanches.indexOf(second), 1);
  assert.equal((await f.service.getFriend('73')).data.cleanHeld, true);
  await assertDeferred();
  f.friendRanches.push(second);

  f.failRestore = true;
  assert.equal((await f.service.getFriend('73')).data.sceneRecoveryRequired, true);
  await assertDeferred();
  f.failRestore = false;
  assert.equal(await f.scene.recover(), true);
  await assertDeferred();

  let release;
  let notify;
  const blocked = new Promise(resolve => { release = resolve; });
  const reading = new Promise(resolve => { notify = resolve; });
  f.onRead = method => {
    if (method === 'GetRanchDetail') { notify(); return blocked; }
  };
  const inFlight = f.service.getFriend('73');
  await reading;
  f.reconnect(43);
  release();
  assert.equal((await inFlight).ok, false);
  assert.equal((await receipt()).code, 'RANCH_CONFIRMATION_MISSING');
  f.onRead = undefined;
  f.reconnect(42);
  await assertDeferred();
  const revision = (await f.service.getAutomation()).data.revision;
  const { data: observed } = await f.service.getFriend('73');
  assert.equal(observed.cleanOperation.outcome, 'acknowledged');
  assert.equal(observed.cleanOperation.completed, 0);
  assert.deepEqual(observed.cleanOperation.rewards, []);
  assert.equal((await f.service.getAutomation()).data.revision, revision);
  assert.equal((await f.service.getState()).data.lastOperation.outcome, 'acknowledged');
  assert.equal(f.writes, 1);
});

test('lost clean admission can cancel the still-prepared quote without visiting or dispatching again', async () => {
  const f = fixture();
  f.friendRanches.push({ ranch_inst_id: '51', hazards: [{ hazard_id: '2', owner: '50', hazard_type: 1 }] });
  const { data: quote } = await f.service.prepare('cleanFriend', { hostGid: '73' });
  assert.equal((await f.service.getCleanOperation(quote.id)).data.cleanReview, 'not_admitted');
  const calls = f.calls.length;
  assert.equal((await f.service.acknowledge(quote.id)).data.outcome, 'not_sent');
  assert.equal((await f.service.execute(quote.id)).data.replayed, true);
  assert.equal(f.calls.length, calls);
  assert.equal(f.writes, 0);
});

test('friend ranch rechecks targets before dispatch and fences a mismatched receipt without awarding it', async () => {
  const f = fixture();
  const lot = { item_id: '1060001', can_steal: true, remain_num: '2' };
  f.friendRanches.push({ ranch_inst_id: '51', shelves: [{ slot_index: 0, can_steal: true, lots: [lot] }] });
  const quote = await f.service.prepare('stealFriend', { hostGid: '73' });
  assert.equal(quote.ok, true);
  lot.can_steal = false;
  assert.equal((await f.service.execute(quote.data.id)).code, 'RANCH_STATE_CHANGED');
  assert.equal(f.writes, 0);
  lot.can_steal = true;
  f.mutateReply = reply => ({ ...reply, op_results: [{ ...reply.op_results[0], facility_inst_id: '12' }] });
  const result = await f.service.execute(quote.data.id);
  assert.equal(result.data.outcome, 'reconciled');
  assert.equal(result.data.completed, 0);
  assert.equal(result.data.shelfReview.guarded, 1);
  assert.equal(result.data.friendGid, '73');
  assert.equal((await f.service.execute(quote.data.id)).data.replayed, true);
  assert.equal((await f.service.prepare('stealFriend', { hostGid: '73' })).code, 'RANCH_STATE_CHANGED');
  assert.equal((await f.service.getState()).ok, true);
  assert.equal((await f.service.acknowledge(quote.data.id)).code, 'RANCH_AUTO_RECONCILING');
  assert.equal((await f.service.getFriend('73')).ok, true);
  assert.equal((await f.service.getOperation(quote.data.id)).data.outcome, 'reconciled');
  assert.equal(f.writes, 1);
});

function yakShelves(f, count = 5) {
  f.realScene = true;
  f.friendRoster.push(flaggedFriend('73'));
  const shelves = Array.from({ length: count }, (_, slot_index) => ({ slot_index, can_steal: true,
    lots: [{ item_id: '1070008', animal_id: '70008', base_num: '5', remain_num: '2', can_steal: true }] }));
  f.friendRanches.push({ ranch_inst_id: '51', shelves });
  return shelves;
}
const yakReceipt = slot => ({ facility_inst_id: '51', kind: 2, target_id: String(slot), rewards: [{ id: '1070008', count: '1' }] });

test('#80 five shelves and one yak wool receipt settle without a click or a replay', async t => {
  const records = ranchLogs(t);
  const f = fixture();
  const shelves = yakShelves(f);
  f.stealReply = request => {
    assert.deepEqual(request.targets.map(row => row.slot_index), [0, 1, 2, 3, 4]);
    shelves[1].lots[0].stealers = ['42'];
    shelves[2].lots.length = 0;
    shelves[3].lots[0].base_num = '6';
    return { op_results: [yakReceipt(0)] };
  };
  await setOnlyAutomation(f, { friendSteal: true });
  const response = await f.service.automate('steal');
  assert.equal(response.ok, true, response.error);
  const result = response.data;
  assert.equal(result.outcome, 'reconciled');
  assert.deepEqual([result.completed, result.requested], [1, 5]);
  assert.deepEqual(result.rewards.map(({ name, count }) => [name, count]), [['牦牛毛', '1']]);
  assert.deepEqual(result.shelfReview, { total: 5, eligible: 1, guarded: 1, unavailable: 2, replaced: 1 });
  assert.deepEqual(f.calls, ['PlayerSceneLogin', 'EnterHomestead', 'GetRanchDetail', 'StealProduce', 'GetRanchDetail', 'LeaveHomestead', 'PlayerSceneLogin']);
  const log = records.filter(row => row.meta.event === 'ranch_automation_action');
  assert.equal(log.length, 1);
  assert.match(log[0].message, /已自动核验.*1\/5 项.*牦牛毛×1/);
  assert.doesNotMatch(log[0].message, /人工/);
  assert.equal((await f.service.getOperation(result.id)).data.automatic, true);
  assert.equal((await f.service.acknowledge(result.id)).code, 'RANCH_AUTO_RECONCILING');
  f.service = f.make();
  assert.equal((await f.service.execute(result.id)).data.replayed, true);
  assert.equal((await f.service.getFriend('73')).data.stealCount, 2);
  const later = [];
  f.stealReply = request => {
    later.push(request.targets.map(row => row.slot_index));
    return { op_results: request.targets.map(row => yakReceipt(row.slot_index)) };
  };
  assert.equal((await f.service.automate('steal')).data.completed, 2);
  assert.deepEqual(later, [[3, 4]]);
  f.advance(600000);
  assert.equal((await f.service.getFriend('73')).data.stealCount, 0);
  shelves[0].lots[0].remain_num = '3';
  assert.equal((await f.service.getFriend('73')).data.stealCount, 1);
  assert.equal((await f.service.automate('steal')).data.completed, 1);
  assert.deepEqual(later, [[3, 4], [0]]);
  assert.equal(f.writes, 3);
  shelves[0].lots[0].stolen_num = '2';
  assert.equal((await f.service.getFriend('73')).data.stealCount, 0);
  shelves[0].lots[0].stolen_num = '0'; // Same type and quantity, but the server reset the lot's theft count.
  assert.equal((await f.service.getFriend('73')).data.stealCount, 1);
});

test('#80 failed detail resumes on the worker after restart while other targets continue', async t => {
  const records = ranchLogs(t);
  const f = fixture();
  yakShelves(f);
  f.friendHosts.push('74');
  f.friendRoster.push(flaggedFriend('74'));
  f.friendRanches[0].hazards = [{ hazard_id: '2', owner: '50', hazard_type: 1 }];
  f.stealReply = () => ({ op_results: [yakReceipt(0)] });
  let offlineDetail = true;
  f.onRead = method => {
    if (offlineDetail && method === 'GetRanchDetail' && f.friendVisits.at(-1) === '73' && f.writes) throw new Error('read unavailable');
  };
  await setOnlyAutomation(f, { friendSteal: true, friendClean: true, harvest: true });
  const result = (await f.service.automate('steal')).data;
  assert.deepEqual([result.outcome, result.completed, result.requested], ['partial', 1, 5]);
  assert.equal(result.stealReview, 'checking');
  const stored = JSON.parse(fs.readFileSync(f.file)).friendStealChecks['42:73'].review;
  assert.deepEqual(stored.operation.stealReceipt, { keys: ['51:0'], valid: true });
  assert.deepEqual(stored.operation.rewards.map(row => row.count), ['1']);
  f.service = f.make();
  f.reconnect(99);
  assert.equal((await f.service.getOperation(result.id)).code, 'RANCH_CONFIRMATION_MISSING');
  assert.equal((await f.service.getState()).data.lastOperation, null);
  f.reconnect(42);
  f.blockedFriends.push('73');
  f.advance(31000);
  assert.equal((await f.service.automate('steal')).data.friendGid, '74');
  assert.equal((await f.service.automate('farm')).data.outcome, 'confirmed');
  assert.equal((await f.service.automate('help')).data.outcome, 'confirmed');
  assert.equal(f.friendVisits.at(-1), '74');
  const last = JSON.parse(fs.readFileSync(f.file)).lastOperation.id;
  f.blockedFriends.length = 0;
  const previousVisits = f.friendVisits.length;
  const policy = (await f.service.getAutomation()).data.policy;
  await f.service.setAutomation({ ...policy, enabled: false });
  f.friendQuiet = true;
  assert.equal((await f.service.automate('farm')).data.skipped, true);
  assert.equal(f.friendVisits.length, previousVisits);
  f.friendQuiet = false;
  assert.equal(f.service.schedule().farm, true);
  assert.equal((await f.service.automate('farm')).ok, false);
  assert.equal((await f.service.automate('farm')).data.skipped, true);
  assert.equal(f.friendVisits.length, previousVisits + 1);
  offlineDetail = false;
  f.advance(30001);
  const writeCount = f.writes;
  assert.equal((await f.service.automate('farm')).ok, true);
  const checked = (await f.service.getOperation(result.id)).data;
  assert.equal(checked.outcome, 'reconciled');
  assert.deepEqual([checked.completed, checked.shelfReview.eligible, checked.shelfReview.guarded], [1, 4, 1]);
  assert.equal(JSON.parse(fs.readFileSync(f.file)).lastOperation.id, last);
  const updates = records.filter(row => row.meta.reason === 'friend_steal_reconciled');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].meta.event, 'ranch_automation_status');
  assert.equal(updates[0].meta.rewards, undefined);
  assert.deepEqual(f.service.schedule(), {});
  assert.equal(f.writes, writeCount);
});

test('#80 migrates a v2.3.72 partial receipt and checks the complete original room before releasing it', async () => {
  const f = fixture();
  const shelves = yakShelves(f);
  await setOnlyAutomation(f, { friendSteal: true });
  f.stealReply = () => ({ op_results: [yakReceipt(3)] });
  f.onRead = method => { if (method === 'GetRanchDetail' && f.writes) throw new Error('restart'); };
  const result = (await f.service.automate('steal')).data;
  const data = JSON.parse(fs.readFileSync(f.file));
  const quote = data.quotes.find(row => row.id === result.id);
  delete data.friendStealChecks;
  for (const op of [data.lastOperation, quote.result]) {
    delete op.stealReceipt; delete op.stealReview; delete op.automatic;
  }
  for (const offer of quote.plan.friendOffers) { delete offer.batch; delete offer.remaining; delete offer.stolen; }
  fs.writeFileSync(f.file, JSON.stringify(data));
  f.service = f.make(); f.onRead = null;
  assert.equal((await f.service.getOperation(result.id)).data.stealReview, 'checking');
  f.friendFacilityIds.push('52');
  f.friendRanches[0].ranch_inst_id = '52';
  assert.equal((await f.service.getFriend('73')).data.stealCount, 0);
  assert.equal((await f.service.getOperation(result.id)).data.outcome, 'partial');
  f.friendRanches[0].ranch_inst_id = '51';
  const before = f.calls.filter(name => name === 'StealProduce').length;
  assert.equal((await f.service.automate('farm')).ok, true);
  const checked = (await f.service.getOperation(result.id)).data;
  assert.deepEqual([checked.outcome, checked.completed, checked.shelfReview.guarded], ['reconciled', 1, 5]);
  assert.deepEqual(checked.rewards.map(row => row.count), ['1']);
  assert.equal((await f.service.getFriend('73')).data.stealCount, 0);
  shelves[1].lots[0].remain_num = '4';
  assert.equal((await f.service.getFriend('73')).data.stealCount, 1);
  assert.equal(f.calls.filter(name => name === 'StealProduce').length, before);
});

test('#80 ignores duplicate and foreign evidence without losing a separate valid shelf reward', async () => {
  const f = fixture();
  yakShelves(f);
  f.stealReply = () => ({ op_results: [yakReceipt(0), yakReceipt(1), yakReceipt(1), { ...yakReceipt(2), facility_inst_id: '99' }] });
  await setOnlyAutomation(f, { friendSteal: true });
  const result = (await f.service.automate('steal')).data;
  assert.equal(result.outcome, 'reconciled');
  assert.deepEqual([result.completed, result.rewards[0].count, result.shelfReview.guarded], [1, '1', 5]);
  assert.equal(f.writes, 1);
});

test('#80 persists paid shelves before a delayed verification read and never mistakes a remaining lot for a refill', async () => {
  const f = fixture();
  const shelves = yakShelves(f, 2);
  shelves[0].lots.push({ ...shelves[0].lots[0], animal_id: '70009' });
  f.stealReply = () => ({ op_results: [yakReceipt(0)] });
  await setOnlyAutomation(f, { friendSteal: true });
  let allowRead, seeRead;
  const reading = new Promise(resolve => { seeRead = resolve; });
  const release = new Promise(resolve => { allowRead = resolve; });
  f.onRead = async method => {
    if (method === 'GetRanchDetail' && f.writes) { seeRead(); await release; }
  };
  const action = f.service.automate('steal');
  await reading;
  try {
    const id = JSON.parse(fs.readFileSync(f.file)).lastOperation.id;
    assert.deepEqual((await f.service.getOperation(id)).data.rewards.map(row => row.count), ['1']);
    assert.equal((await f.service.execute(id)).data.replayed, true);
    assert.equal((await f.service.automate('steal')).data.skipped, true);
    assert.equal(f.writes, 1);
    shelves[0].lots.shift();
  } finally { allowRead(); }
  const final = (await action).data;
  assert.deepEqual([final.shelfReview.guarded, final.shelfReview.eligible], [1, 1]);
  assert.equal((await f.service.getFriend('73')).data.stealCount, 1);
  assert.equal(f.writes, 1);
});

test('#80 survives replacement before receipt persistence and merges a late payout without overwriting later work', async () => {
  const f = fixture();
  yakShelves(f);
  f.realScene = false; // The two service instances model two worker lifetimes sharing the durable ledger.
  await setOnlyAutomation(f, { friendSteal: true, harvest: true });
  let notifyWrite, releaseWrite;
  const started = new Promise(resolve => { notifyWrite = resolve; });
  const waiting = new Promise(resolve => { releaseWrite = resolve; });
  f.onRead = async method => { if (method === 'StealProduce') { notifyWrite(); await waiting; } };
  f.stealReply = () => ({ op_results: [yakReceipt(0)] });
  const prior = f.service.automate('steal');
  await started;
  const replacement = f.make();
  const id = JSON.parse(fs.readFileSync(f.file)).lastOperation.id;
  let laterId;
  try {
    assert.equal((await replacement.getOperation(id)).data.outcome, 'unknown');
    f.advance(31000);
    assert.equal((await replacement.automate('farm')).ok, true);
    const checked = (await replacement.getOperation(id)).data;
    assert.deepEqual([checked.outcome, checked.completed, checked.shelfReview.guarded], ['reconciled', 0, 5]);
    laterId = (await replacement.automate('farm')).data.id;
    assert.ok(laterId && laterId !== id);
  } finally { releaseWrite(); }
  const paid = (await prior).data;
  assert.deepEqual([paid.outcome, paid.completed, paid.rewards[0].count], ['reconciled', 1, '1']);
  assert.equal((await replacement.getOperation(id)).data.completed, 1);
  assert.equal((await replacement.getState()).data.lastOperation.id, laterId);
  assert.equal((await replacement.execute(id)).data.replayed, true);
  assert.equal(f.calls.filter(method => method === 'StealProduce').length, 1);
});

test('archived friend cleaning protects the original target through restart and later operations', async () => {
  const f = fixture();
  const id = await unknownClean(f);
  for (const delay of [30000, 30000, 30000, 300000]) {
    f.advance(delay);
    await f.service.automate('farm');
  }
  const readTarget = () => f.service.getFriend('73');
  const prepareTarget = () => f.service.prepare('cleanFriend', { hostGid: '73' });
  const { data: archived } = await f.service.getCleanOperation(id);
  assert.equal(archived.cleanHeld, true);
  assert.equal(archived.completed, 0);
  f.timeout(false);
  f.service = f.make();
  assert.equal((await prepareTarget()).code, 'RANCH_RESULT_UNCONFIRMED');
  assert.equal((await readTarget()).data.cleanHeld, true);

  f.friendHosts.push('74');
  f.friendRoster.push(flaggedFriend('73'), flaggedFriend('74'));
  assert.equal((await f.service.runFriendTask('cleanFriend', 0, () => true)).data.outcome, 'no_target');
  await setOnlyAutomation(f, { friendClean: true });
  assert.equal((await f.service.automate('help')).data.skipped, true);
  assert.equal(f.writes, 1, 'the same unknown targets cannot be sent on a new confirmation');

  f.advance(60 * 60000);
  const other = await f.service.automate('help');
  assert.equal(other.data.outcome, 'confirmed');
  assert.equal(other.data.friendGid, '74', 'another friend can use the same facility and hazard IDs');
  assert.equal(f.writes, 2);

  const original = f.friendRanches.shift();
  assert.equal((await readTarget()).data.cleanHeld, true, 'missing original facilities cannot release the hold');
  original.hazards = [{ hazard_id: '4', owner: '50', hazard_type: 1 }];
  f.friendRanches.push(original);
  f.advance(60 * 60000);
  assert.equal((await f.service.automate('help')).data.skipped, true, 'normal scheduled visits settle the hold without writing');
  assert.equal((await f.service.getCleanOperation(id)).data.outcome, 'acknowledged');
  assert.equal(f.writes, 2);
  assert.equal((await f.service.getState()).data.lastOperation.friendGid, '74', 'an older hold cannot replace a newer receipt');
  const { data: newQuote } = await prepareTarget();
  f.mutateReply = reply => ({ ...reply, op_results: [{ ...reply.op_results[0], target_id: '4' }] });
  assert.equal((await f.service.execute(newQuote.id)).data.outcome, 'confirmed');
  assert.equal((await f.service.execute(id)).data.replayed, true);
  assert.equal(f.writes, 3);
});

test('the owning player can still read and replay a held cleanup after later quotes evict it from the recent list', async () => {
  const f = fixture();
  const id = await unknownClean(f);
  for (const delay of [30000, 30000, 30000, 300000]) {
    f.advance(delay);
    await f.service.automate();
  }
  f.reconnect(43);
  assert.equal((await f.service.execute(id)).code, 'RANCH_CONFIRMATION_MISSING');
  f.reconnect(42);
  let newerId;
  for (let index = 0; index < 21; index++) newerId = await quoteBuy(f);
  f.timeout(false);
  assert.equal((await f.service.execute(newerId)).data.outcome, 'confirmed');
  const persisted = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  assert.equal(persisted.quotes.some(row => row.id === id), false);
  assert.equal(persisted.lastOperation.id, newerId);
  f.service = f.make();
  const { data: original } = await f.service.getCleanOperation(id);
  assert.equal(original.cleanReview, 'deferred');
  const { data: replay } = await f.service.execute(id);
  assert.deepEqual(replay, { ...original, replayed: true });
  f.reconnect(43);
  assert.equal((await f.service.getCleanOperation(id)).code, 'RANCH_CONFIRMATION_MISSING');
  assert.equal((await f.service.execute(id)).code, 'RANCH_CONFIRMATION_MISSING');
  assert.equal(f.writes, 2, 'the held request and unrelated purchase were sent once each');
});

test('a recently reconciled cleanup outside the quote list remains bound to its player', async () => {
  const f = fixture();
  const id = await unknownClean(f);
  for (const delay of [30000, 30000, 30000, 300000]) {
    f.advance(delay);
    await f.service.automate();
  }
  for (let index = 0; index < 21; index++) await quoteBuy(f);
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).quotes.some(row => row.id === id), false);
  f.friendRanches[0].hazards = [];
  assert.equal((await f.service.getFriend('73')).data.cleanOperation.outcome, 'acknowledged');
  const read = async () => (await f.service.getState()).data.lastOperation;
  const { data: result } = await f.service.getCleanOperation(id);
  assert.equal(result.outcome, 'acknowledged');
  assert.deepEqual(await read(), result);
  assert.equal(Object.hasOwn(result, 'owner'), false);
  assert.deepEqual((await f.service.execute(id)).data, { ...result, replayed: true });
  assert.equal((await f.service.acknowledge({ feedReceiptId: id })).code, 'RANCH_INVALID_ARGUMENT');
  f.reconnect(43);
  assert.equal((await f.service.getCleanOperation(id)).code, 'RANCH_CONFIRMATION_MISSING');
  assert.equal((await f.service.execute(id)).code, 'RANCH_CONFIRMATION_MISSING');
  const wrongReceiptType = await f.service.acknowledge({ feedReceiptId: id });
  assert.equal(wrongReceiptType.code, 'RANCH_INVALID_ARGUMENT');
  assert.equal(wrongReceiptType.data, undefined);
  assert.equal(await read(), null);
  assert.equal(f.writes, 1);
});

test('real service prepares without writes; fresh price changes reject, confirmed receipt is not replayed', async () => {
  const f = fixture(); const id = await quoteBuy(f); assert.equal(f.writes, 0);
  f.price(11); assert.equal((await f.service.execute(id)).code, 'RANCH_STATE_CHANGED'); assert.equal(f.writes, 0);
  f.price(10); const result = await f.service.execute(id); assert.equal(result.data.outcome, 'confirmed'); assert.equal(f.writes, 1);
  assert.equal((await f.make().execute(id)).data.replayed, true); assert.equal(f.writes, 1);
});
test('only proven unsent automatic writes release their durable budget reservation', async () => {
  const f = fixture(); const policy = (await f.service.getAutomation()).data.policy;
  await f.service.setAutomation({ ...policy, enabled: true, buyEnabled: true, goodsId: '10002', currencyDailyLimit: 10 });
  const auto = (await f.service.getAutomation()).data;
  const quote = await f.service.prepare('buy', { shopId: '5', goodsId: '10002', count: 1 }, auto.revision);
  f.rejectUnsent = true;
  assert.equal((await f.service.execute(quote.data.id)).data.outcome, 'not_sent');
  assert.equal(f.writes, 0); assert.equal((await f.service.getAutomation()).data.usage['buy:1007'], '0');
  f.rejectUnsent = false;
  const retry = await f.service.prepare('buy', { shopId: '5', goodsId: '10002', count: 1 }, auto.revision);
  f.timeout(); assert.equal((await f.service.execute(retry.data.id)).data.outcome, 'unknown');
  assert.equal((await f.make().getAutomation()).data.usage['buy:1007'], '10');
  f.advance(86400000);
  assert.equal((await f.make().automate()).data.skipped, true); assert.equal(f.writes, 1);
});
test('a bridged queue rejection refunds the write reservation, while a bridged timeout stays unknown and never replays', async () => {
  const f = fixture(); const policy = (await f.service.getAutomation()).data.policy;
  const settings = await f.service.setAutomation({ ...policy, enabled: true, buyEnabled: true, goodsId: '10002', currencyDailyLimit: 10 });
  const prepare = () => f.service.prepare('buy', { shopId: '5', goodsId: '10002', count: 1 }, settings.data.revision);
  const first = await prepare();
  assert.equal(first.ok, true, first.error);
  f.queueFull = true;
  const rejected = await f.service.execute(first.data.id);
  assert.equal(rejected.data.outcome, 'not_sent');
  assert.equal(rejected.operationNotSent, undefined);
  assert.equal(f.writes, 0);
  assert.equal((await f.service.getAutomation()).data.usage['buy:1007'], '0');

  f.queueFull = false;
  const second = await prepare();
  assert.equal(second.ok, true, second.error);
  f.timeout();
  const timedOut = await f.service.execute(second.data.id);
  assert.equal(timedOut.data.outcome, 'unknown');
  assert.equal(timedOut.operationNotSent, undefined);
  const replacement = f.make();
  assert.equal((await replacement.execute(second.data.id)).data.outcome, 'unknown');
  assert.equal((await replacement.getAutomation()).data.usage['buy:1007'], '10');
  assert.equal(f.writes, 1);
});

test('商城明确拒绝退回本单额度，重开可继续出售并按新报价购入', async () => {
  const f = fixture();
  f.realScene = true;
  f.facilities[0] = stockRoom('11', 1, 4);
  await setOnlyAutomation(f, { buyEnabled: true, goodsId: '10002', currencyDailyLimit: 22, sellProducts: true });
  const prepare = async () => {
    const { data: { revision } } = await f.service.getAutomation();
    const quote = await f.service.prepare('buy', { shopId: '5', goodsId: '10002', count: 1 }, revision);
    assert.ok(quote.ok, quote.error);
    return quote.data.id;
  };
  assert.equal((await f.service.execute(await prepare())).data.outcome, 'confirmed');
  const id = await prepare();
  f.onBuy = () => { throw decode(encode(Object.assign(new Error('synthetic decline'), {
    isServerBusinessError: true, serverErrorCode: 104,
  }))); };
  const rejected = await f.service.execute(id);
  assert.equal(rejected.data?.outcome, 'rejected', JSON.stringify(rejected));
  assert.equal((await f.service.getAutomation()).data.usage['buy:1007'], '10');
  assert.equal(f.cubs.get('60001'), 1);
  delete f.onBuy;
  f.service = f.make();
  assert.equal((await f.service.getOperation(id)).data.outcome, 'rejected');
  assert.equal((await f.service.execute(id)).data.replayed, true);
  f.products.push(saleStack('101', '1060002', 3));
  f.price(12);
  const settled = [];
  for (let i = 0; i < 8 && settled.length < 2; i++) {
    f.advance(31000);
    const result = (await f.service.automate()).data;
    if (result?.outcome === 'confirmed') settled.push(result.action);
  }
  assert.deepEqual(settled.sort(), ['buy', 'sell']);
  assert.equal((await f.service.getAutomation()).data.usage['buy:1007'], '22');
  assert.equal(f.cubs.get('60001'), 2);
  assert.equal(f.calls.filter(method => method === 'BuyGoods').length, 3);
});

test('商城超时、连接变化、旧会话和冲突标记的拒绝保留预占及未知单防重', async () => {
  const refused = { isServerBusinessError: true, serverErrorCode: 104 };
  const failureCases = [
    { status: 504 },
    { code: 'LOCAL_REQUEST_TIMEOUT' },
    { code: 'SESSION_CONNECTION_CHANGED' },
    { isServerBusinessError: true },
    { ...refused, unknown: true },
    { ...refused, status: 504 },
    { ...refused, outcome: 'not_sent' },
    { ...refused, isGovernedRejection: true, governedReason: 'budget_method' },
    { ...refused, code: 'LOCAL_REQUEST_TIMEOUT' },
    { isGovernedRejection: true, governedReason: 'budget_method', statusCode: 504 },
    { isLocalRequestRejection: true, status: 504 },
  ];
  const variants = failureCases.flatMap(flags => [[flags, error => error], [flags, error => decode(encode(error))]]);
  variants.push([refused, error => {
    const packet = pack(error);
    const node = packet.nodes[packet.root.ref];
    node.entries = node.entries.filter(([key]) => key !== 'unknown');
    return unpack(packet);
  }]);
  for (const [flags, transport] of variants) {
    const f = fixture();
    f.realScene = true;
    f.facilities[0] = stockRoom('11', 1, 4);
    await setOnlyAutomation(f, { buyEnabled: true, goodsId: '10002', currencyDailyLimit: 10, sellProducts: true });
    f.onBuy = () => { throw transport(Object.assign(new Error('synthetic failure'), flags)); };
    const { data: { revision } } = await f.service.getAutomation();
    const quote = await f.service.prepare('buy', { shopId: '5', goodsId: '10002', count: 1 }, revision);
    assert.ok(quote.ok, quote.error);
    const result = await f.service.execute(quote.data.id);
    assert.equal(result.data?.outcome, 'unknown', JSON.stringify({ flags, result }));
    const id = result.data.id;
    f.service = f.make();
    assert.equal((await f.service.getAutomation()).data.usage['buy:1007'], '10');
    assert.equal((await f.service.execute(id)).data.replayed, true);
    f.products.push(saleStack('101', '1060002', 3));
    await f.service.automate();
    assert.equal(f.writes, 1);
    assert.equal((await f.service.getAutomation()).data.usage['buy:1007'], '10');
  }
});
test('place subtracts exact inventory reserve before imposing batch and capacity limits', () => {
  const { DEFAULT_POLICY, chooseAction } = require('../src/services/ranch-policy');
  const state = { cubs: [{ id: '60001', count: '100', locked: false }], facilities: [{ id: '11', active: true, ranch: { capacity: 4, count: 0 } }] };
  const action = chooseAction({ ...DEFAULT_POLICY, placeEnabled: true, cubId: '60001', ranchId: '11', cubReserve: 60, cubDailyLimit: 50 }, state, 5);
  assert.equal(action.input.count, 4);
});
test('authenticated offline worker can disable automation without a game read', async () => {
  const { registerAdminRanchRoutes } = require('../src/controllers/admin-ranch-routes');
  const routes = new Map(); let saved;
  registerAdminRanchRoutes({ app: { get() {}, post: (route, handler) => routes.set(route, handler) },
    getAccountIdFromRequest: () => 'account-a', canAccessAccount: () => true,
    provider: { isAccountRunning: () => true, getStatus: () => { throw new Error('connection must not gate configuration'); },
      setRanchAutomation: async (_id, value) => { saved = value; return { ok: true, data: value }; } } });
  const res = { status() { return this; }, json(value) { this.body = value; return this; } };
  await routes.get('/api/ranch/automation')({ body: { enabled: false } }, res);
  assert.equal(saved.enabled, false); assert.equal(res.body.ok, true);
});
test('explicit acknowledgement cancels an unconsumed quote durably without replaying it', async () => {
  const f = fixture(); const id = await quoteBuy(f);
  await f.service.getState();
  const result = await f.service.acknowledge(id);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.data.outcome, 'not_sent');
  assert.equal(f.writes, 0);
  assert.equal((await f.make().acknowledge(id)).data.outcome, 'not_sent', 'a lost cancellation reply is safe to acknowledge again');
  assert.equal((await f.make().execute(id)).data.outcome, 'not_sent');
  assert.equal(f.writes, 0);
  const fresh = await quoteBuy(f);
  assert.notEqual(fresh, id);
  assert.equal((await f.service.execute(fresh)).data.outcome, 'confirmed');
  assert.equal(f.writes, 1);
});
test('explicit cancellation stops a preflight that was already waiting for its read', async () => {
  const f = fixture(); const id = await quoteBuy(f);
  let entered; let release;
  const started = new Promise(resolve => { entered = resolve; });
  const paused = new Promise(resolve => { release = resolve; });
  f.onRead = async method => { if (method === 'GetBag') { entered(); await paused; } };
  const old = f.service.execute(id);
  await started;
  let cancelled;
  try {
    cancelled = await f.service.acknowledge(id);
  } finally { release(); }
  const late = await old;
  assert.equal(cancelled.ok, true, cancelled.error);
  assert.equal(cancelled.data.outcome, 'not_sent');
  assert.equal(late.ok, true, late.error);
  assert.equal(late.data.outcome, 'not_sent');
  assert.equal(late.data.replayed, true);
  assert.equal(f.writes, 0);
});
test('a prepared quote cannot acknowledge or replace a different unknown write', async () => {
  const f = fixture(); const sent = await quoteBuy(f); const prepared = await quoteBuy(f);
  f.timeout();
  assert.equal((await f.service.execute(sent)).data.outcome, 'unknown');
  const denied = await f.service.acknowledge(prepared);
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'RANCH_INVALID_ARGUMENT');
  const data = JSON.parse(fs.readFileSync(f.file));
  assert.equal(data.lastOperation.id, sent);
  assert.equal(data.lastOperation.outcome, 'unknown');
  assert.equal(data.quotes.find(row => row.id === prepared).status, 'prepared');
  assert.equal(f.writes, 1);
});
test('timeout persists across replacement, blocks manual and automatic until a fresh observed acknowledgement', async () => {
  const f = fixture(); const id = await quoteBuy(f); f.timeout();
  assert.equal((await f.service.execute(id)).data.outcome, 'unknown');
  const next = f.make(); assert.equal((await next.prepare('produce', { all: true })).code, 'RANCH_RESULT_UNCONFIRMED');
  assert.equal((await next.acknowledge(id)).code, 'RANCH_REFRESH_REQUIRED');
  await next.getState(); assert.equal((await next.acknowledge(id)).data.outcome, 'acknowledged');
  assert.equal((await next.execute(id)).data.replayed, true); assert.equal(f.writes, 1);
});
test('automatic patrol reconciles a replaced connection without opening the panel or replaying the purchase', async () => {
  const f = fixture();
  await setOnlyAutomation(f, { produce: true });
  const id = await quoteBuy(f);
  f.timeout();
  assert.equal((await f.service.execute(id)).data.outcome, 'unknown');
  f.reconnect();
  f.timeout(false);
  assert.equal((await f.service.automate()).data.skipped, true);
  const receipt = (await f.service.execute(id)).data;
  assert.equal(receipt.outcome, 'connection_closed');
  assert.equal(receipt.replayed, true);
  assert.equal(f.writes, 1);
  assert.equal((await f.service.automate()).data.action, 'produce');
});

test('a reconnect settles the unknown receipt from the old socket only after a fresh read', async () => {
  const f = fixture(); const id = await quoteBuy(f); f.timeout();
  assert.equal((await f.service.execute(id)).data.outcome, 'unknown');
  assert.equal((await f.service.prepare('produce', { all: true })).code, 'RANCH_RESULT_UNCONFIRMED');
  f.reconnect();
  const state = await f.service.getState();
  assert.equal(state.ok, true, state.error);
  assert.equal(state.data.lastOperation.outcome, 'connection_closed');
  assert.equal(state.data.lastOperation.completed, 0);
  assert.match(state.data.lastOperation.message, /不会重放/);
  const next = await f.service.prepare('produce', { all: true });
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(next.data.action, 'produce');
  assert.equal((await f.service.execute(id)).data.replayed, true);
  assert.equal(f.writes, 1, 'the reconnect settlement never replays the old write');
});
test('confirmed buy survives malformed refreshed DTO and cancel prevents dispatch', async () => {
  const f = fixture(); const id = await quoteBuy(f); f.malformed();
  const result = await f.service.execute(id); assert.equal(result.ok, true); assert.equal(result.data.outcome, 'confirmed');
  assert.equal(result.data.snapshot, null); assert.equal(result.data.refreshRequired, true);
  const g = fixture(); const pending = await quoteBuy(g); await g.service.cancel(pending);
  assert.equal((await g.service.execute(pending)).data.outcome, 'not_sent'); assert.equal(g.writes, 0);
});
test('invalid refreshed state cannot authorize acknowledgement of an unknown write', async () => {
  const f = fixture(); const id = await quoteBuy(f); f.timeout(); f.malformed();
  assert.equal((await f.service.execute(id)).data.outcome, 'unknown');
  assert.equal((await f.service.getState()).ok, false);
  assert.equal((await f.service.acknowledge(id)).code, 'RANCH_REFRESH_REQUIRED');
});
test('place checks new animal and exact destination, duplicate and missing receipt targets', async () => {
  for (const mutate of [null, r => ({ op_results: r.op_results.map(x => ({ ...x, facility_inst_id: '99' })) }),
    r => ({ op_results: [r.op_results[0], r.op_results[0]] }), () => ({ op_results: [] })]) {
    const f = fixture(); f.mutateReply = mutate; f.cubs.set('60001', 5);
    const quote = await f.service.prepare('place', { ranchId: '11', itemId: '60001', count: 2 }); assert.equal(quote.ok, true);
    const result = await f.service.execute(quote.data.id); assert.equal(result.data.outcome, mutate ? 'unknown' : 'confirmed');
  }
});
test('automation is opt-in, shares durable intent and budget, stops after config changes and respects admission', async () => {
  const f = fixture(); assert.equal((await f.service.automate()).data.skipped, true); assert.equal(f.calls.length, 0);
  let config = (await f.service.getAutomation()).data.policy;
  config = { ...config, enabled: true, buyEnabled: true, goodsId: '10002', currencyDailyLimit: 10, currencyReserve: 90 };
  await f.service.setAutomation(config);
  const data = JSON.parse(fs.readFileSync(f.file)); data.automation.cursor = 6; fs.writeFileSync(f.file, JSON.stringify(data));
  f.advance(31000); f.allow(false); await f.service.automate(); assert.equal(f.writes, 0); f.allow(true);
  f.beforeWrite(() => {
    const saved = JSON.parse(fs.readFileSync(f.file)); assert.equal(saved.lastOperation.outcome, 'pending');
    assert.equal(saved.automation.usage['buy:1007'], '10');
  });
  const result = await f.service.automate(); assert.equal(result.data.outcome, 'confirmed', JSON.stringify(result)); assert.equal(f.writes, 1);
  const next = f.make(); const auto = (await next.getAutomation()).data; assert.equal(auto.usage['buy:1007'], '10');
  const q = await next.prepare('buy', { shopId: '5', goodsId: '10002', count: 1 }, auto.revision);
  assert.equal(q.code, 'RANCH_AUTOMATION_PAUSED');
  await next.setAutomation({ ...config, currencyDailyLimit: 30, currencyReserve: 0 });
  const revision = (await next.getAutomation()).data.revision;
  const prepared = await next.prepare('buy', { shopId: '5', goodsId: '10002', count: 1 }, revision);
  assert.equal(prepared.ok, true);
  await next.setAutomation({ ...config, enabled: false });
  assert.equal((await next.execute(prepared.data.id)).code, 'RANCH_AUTOMATION_PAUSED'); assert.equal(f.writes, 1);
});

test('first scene payload is decoded through the real codec without a redundant AllCells read', async () => {
  const f = fixture();
  f.initial = codec.encode('SceneData', { homestead_cells: { grid_width: 10, grid_height: 10, facilities: [] } });
  const result = await f.service.getState();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.facilities.length, 0);
  assert.deepEqual(f.calls, ['GetBag']);
  assert.equal(f.writes, 0);
});
test('malformed first scene data identifies its decoding stage without exposing wire contents', async () => {
  const f = fixture(); f.initial = Buffer.from([0x12, 0x7F]);
  const result = await f.service.getState();
  assert.equal(result.code, 'RANCH_READ_FAILED');
  assert.equal(result.failureStage, 'scene_data');
  assert.equal(result.failureKind, 'decode');
  assert.equal(result.error, '牧场场景数据失败，请稍后重试');
  assert.equal(JSON.stringify(result).includes('out of range'), false);
  assert.equal(f.calls.length, 0); assert.equal(f.writes, 0);
});

test('quote lifetime reports elapsed time after restoration and expires at the boundary without sending an operation', async () => {
  const f = fixture(); f.restoreDelayMs = 12500;
  const { data: quote } = await f.service.prepare('buy', { shopId: '5', goodsId: '10002', count: 1 });
  assert.equal(quote.validForMs, 47500);
  f.advance(quote.validForMs);
  assert.equal((await f.service.execute(quote.id)).code, 'RANCH_QUOTE_EXPIRED');
  assert.equal(f.writes, 0);

  f.restoreDelayMs = 0;
  const fresh = await quoteBuy(f);
  f.onRead = method => { if (method === 'GetBag') f.advance(60000); };
  assert.equal((await f.service.execute(fresh)).code, 'RANCH_QUOTE_EXPIRED');
  assert.equal(f.writes, 0, 'expiry during the fresh pre-write read is enforced');
});

test('an evicted confirmation cannot reissue a prior purchase', async () => {
  const f = fixture();
  const initial = await quoteBuy(f);
  assert.equal((await f.service.execute(initial)).data.outcome, 'confirmed');
  for (let i = 0; i < 21; i++) await quoteBuy(f);
  const replay = await f.service.execute(initial);
  assert.equal(replay.data.outcome, 'confirmed'); assert.equal(replay.data.replayed, true);
  assert.equal(f.writes, 1);
});

test('a game clock correction cannot expire or extend a live confirmation', async () => {
  const f = fixture();
  const valid = await quoteBuy(f); f.correctGameClock(3600000);
  assert.equal((await f.service.execute(valid)).data.outcome, 'confirmed');
  const expired = await quoteBuy(f); f.correctGameClock(-3600000); f.advance(60001);
  assert.equal((await f.service.execute(expired)).code, 'RANCH_QUOTE_EXPIRED');
  assert.equal(f.writes, 1);
});

test('expiry during encoding refunds the durable automation reservation without dispatching', async t => {
  const f = fixture();
  const saved = await f.service.setAutomation({ ...require('../src/services/ranch-policy').DEFAULT_POLICY,
    enabled: true, buyEnabled: true, goodsId: '10002', currencyDailyLimit: 20 });
  const prepared = await f.service.prepare('buy', { shopId: '5', goodsId: '10002', count: 1 }, saved.data.revision);
  const original = codec.encode;
  t.mock.method(codec, 'encode', (name, payload) => {
    const bytes = original(name, payload);
    if (name === codec.ROUTES.buy.request) f.advance(60001);
    return bytes;
  });
  assert.equal((await f.service.execute(prepared.data.id)).code, 'RANCH_QUOTE_EXPIRED');
  assert.equal(f.writes, 0);
  assert.equal((await f.service.getAutomation()).data.usage['buy:1007'], '0');
  assert.equal((await f.service.execute(prepared.data.id)).data.outcome, 'not_sent');
});

test('facility upgrade checks the live price twice, then starts and completes as two distinct confirmations', async () => {
  const f = fixture(true);
  const target = { facilityId: '11' };
  const quote = await f.service.prepare('upgrade', target);
  assert.equal(quote.ok, true, quote.error); assert.equal(quote.data.costItems[0].count, '14000');
  assert.equal(f.writes, 0); assert.equal(f.calls.filter(x => x === 'GetFacilityDetail').length, 1);
  f.upgradeCost = 14001;
  assert.equal((await f.service.execute(quote.data.id)).code, 'RANCH_STATE_CHANGED'); assert.equal(f.writes, 0);
  const fresh = await f.service.prepare('upgrade', target);
  assert.equal(fresh.data.costItems[0].count, '14001');
  const started = await f.service.execute(fresh.data.id);
  assert.equal(started.data.outcome, 'confirmed', started.data.message);
  assert.match(started.data.message, /已开始升级/);
  const nest = started.data.snapshot.facilities.find(x => x.id === '11');
  assert.equal(nest.level, 1); assert.equal(nest.upgrade.status, 'in_progress');
  assert.equal(nest.upgrade.canComplete, false);
  assert.equal((await f.service.prepare('completeUpgrade', target)).ok, false); assert.equal(f.writes, 1);
  f.advance(10000);
  const complete = await f.service.prepare('completeUpgrade', target); assert.equal(complete.ok, true, complete.error);
  assert.equal(complete.data.costItems.length, 0); assert.equal(f.writes, 1);
  const done = await f.service.execute(complete.data.id); assert.equal(done.data.outcome, 'confirmed', done.data.message);
  assert.equal(done.data.snapshot.facilities.find(x => x.id === '11').level, 2);
  assert.equal((await f.service.execute(complete.data.id)).data.replayed, true); assert.equal(f.writes, 2);
});
test('invalid upgrade instance never requests its detail and a mismatched start receipt is held', async () => {
  const f = fixture(true);
  assert.equal((await f.service.prepare('upgrade', { facilityId: '99' })).ok, false);
  assert.equal(f.calls.includes('GetFacilityDetail'), false);
  const q = await f.service.prepare('upgrade', { facilityId: '11' }); assert.equal(q.ok, true, q.error);
  f.mutateReply = reply => ({ ...reply, upgrade: { ...reply.upgrade, target_level: 9 } });
  const result = await f.service.execute(q.data.id);
  assert.equal(result.data.outcome, 'unknown'); assert.equal(f.writes, 1);
  f.advance(60000);
  await f.service.automate();
  const retained = await f.service.execute(q.data.id);
  assert.equal(retained.data.replayed, true);
  assert.equal(retained.data.outcome, 'replanned');
  assert.equal(f.writes, 1);
  assert.equal((await f.service.prepare('completeUpgrade', { facilityId: '11' })).ok, true);
});

const stockPolicy = { enabled: true, harvest: false, produce: false, clean: false, tasks: false,
  stockCoop: true, buyMissingCubs: true, cubDailyLimit: 10, currencyDailyLimit: 100 };
const chick = { id: '10002', item_id: '60001', item_count: '1', price: '10', unlocked: true };
const duck = { ...chick, id: '10003', item_id: '60002', conds: [{ type: 3, param: '12' }] };
const sheep = { ...chick, id: '10008', item_id: '70001' };
const stockRoom = (id, type, capacity) => ({ instance_id: id, facility_id: type === 1 ? 6001001 : 6002001,
  module_type: 5 + type, state: 1, level: 1, capacity, ranch: { ranch_inst_id: id, capacity, animal_count: 0, husbandry_type: type, animals: [] } });

async function startStock(f, overrides = {}) {
  const saved = await f.service.setAutomation({ ...stockPolicy, ...overrides });
  assert.equal(saved.ok, true, saved.error);
  f.advance(30000);
}
async function stockRound(f) {
  const result = await f.service.automate();
  assert.equal(result.ok, true, result.error);
  if (!result.data.skipped) assert.equal(result.data.outcome, 'confirmed', result.data.message);
  f.advance(120000);
  return result.data;
}

test('giant cub stock is opt-in, respects locks, uses the ordinary species and debits the selected cub only', async () => {
  for (const enabled of [false, true]) {
    const f = fixture();
    f.cubs.set('65002', 2);
    f.cubs.set('60002', 3);
    f.cubs.set('75001', 2);
    f.lockedCubs.push({ id: '65003', is_locked: true, count: '6' });
    await startStock(f, { useGiantCubs: enabled, buyMissingCubs: false });
    const result = await stockRound(f);
    assert.equal(result.action, 'place');
    assert.equal(result.completed, enabled ? 2 : 3);
    assert.equal(f.cubs.get('65002'), enabled ? 0 : 2);
    assert.equal(f.cubs.get('60002'), enabled ? 3 : 0);
    assert.equal(f.cubs.get('75001'), 2);
    assert.equal(f.facilities[0].ranch.animals[1].animal_id, '60002');
    assert.equal(f.facilities[0].ranch.animals[1].mutation?.mutation_type, enabled ? 1 : undefined);
    assert.equal(f.writes, 1);
  }
});

test('every configured giant cub goes to its own room and consumes only its giant stack', async () => {
  const species = require('../src/gameConfig/RanchManual.json').animals.filter(row => row.giant_cub_item_id);
  assert.equal(species.length, 35);
  for (const row of species) {
    const f = fixture();
    const coop = row.husbandry_type === '窝';
    f.facilities[0] = stockRoom('11', coop ? 1 : 2, 1);
    f.cubs.set(String(row.giant_cub_item_id), 2);
    f.cubs.set(String(row.cub_item_id), 2);
    await startStock(f, { stockCoop: coop, stockShed: !coop, useGiantCubs: true, buyMissingCubs: false });
    const result = await stockRound(f);
    assert.equal(result.action, 'place', row.name);
    assert.equal(result.completed, 1);
    assert.equal(f.cubs.get(String(row.giant_cub_item_id)), 1);
    assert.equal(f.cubs.get(String(row.cub_item_id)), 2);
    const [placed] = f.facilities[0].ranch.animals;
    assert.equal(placed.animal_id, String(row.id));
    assert.equal(placed.mutation?.mutation_type, 1);
    assert.equal(f.writes, 1);
  }
});

test('a giant debit with a missing or different mutation is uncertain and cannot trigger a second placement', async () => {
  for (const mutation of [undefined, { mutation_type: 0 }, { mutation_type: 2 }]) {
    const f = fixture();
    f.cubs.set('65002', 1);
    f.mutateReply = reply => {
      f.facilities[0].ranch.animals.at(-1).mutation = mutation;
      return reply;
    };
    await startStock(f, { useGiantCubs: true });
    const result = await f.service.automate();
    assert.equal(f.cubs.get('65002'), 0);
    assert.equal(result.data.outcome, 'unknown');
    f.advance(120000);
    await f.make().automate();
    assert.equal(f.writes, 1);
    assert.equal(f.calls.includes('BuyGoods'), false);
  }
});

test('giant stock cannot be confirmed by a new animal without an exact debit and never falls back to buying', async () => {
  const f = fixture();
  f.cubs.set('65002', 3);
  f.skipCubDebit = true;
  await startStock(f, { useGiantCubs: true });
  const result = await f.service.automate();
  assert.equal(result.data.outcome, 'unknown');
  f.advance(120000);
  await f.make().automate();
  assert.equal(f.writes, 1);
  assert.equal(f.calls.includes('BuyGoods'), false);
});

test('stock scheduler places matching unlocked inventory, then buys the highest live tier and stops at capacity', async () => {
  const f = fixture();
  f.cubs.set('60001', 1);
  f.lockedCubs.push({ id: '60001', count: '8', is_locked: true });
  const goods = [
    { ...chick, conds: [{ type: 3, param: '2' }] },
    { ...duck, item_count: '2', limit_count: '4', bought_num: '3' },
    { ...duck, id: '10004', item_id: '60003', conds: [{ type: 3, param: '8' }] },
    { ...duck, id: '10005', item_id: '60004', unlocked: false, conds: [{ type: 3, param: '18' }] },
    sheep,
  ];
  f.goods = () => goods;
  await startStock(f);

  const placed = await stockRound(f);
  assert.equal(placed.action, 'place');
  assert.equal(placed.completed, 1);
  assert.equal(f.calls.includes('ShopInfo'), false, 'stock placement works independently of the shop');
  const purchased = await stockRound(f);
  assert.equal(purchased.action, 'buy');
  assert.equal(purchased.completed, 1);
  assert.deepEqual(purchased.rewards.map(item => [item.id, item.count]), [['60002', '2']]);
  assert.deepEqual(purchased.costs.map(item => [item.id, item.count]), [['1007', '10']]);
  const rest = await stockRound(f);
  assert.equal(rest.action, 'place');
  assert.equal(rest.completed, 2);
  assert.equal((await stockRound(f)).skipped, true);
  assert.equal((await stockRound(f)).skipped, true);
  assert.equal(f.writes, 3);
});

test('stock scheduler shares daily and reserve limits and buys only whole packs within the net shortage', async () => {
  for (const [overrides, expected] of [
    [{ currencyDailyLimit: 25 }, 2],
    [{ currencyReserve: 79 }, 2],
    [{ cubDailyLimit: 3 }, 1],
    [{ cubReserve: 4, currencyDailyLimit: 20 }, 0],
  ]) {
    const f = fixture();
    f.facilities[0] = stockRoom('11', 1, 7);
    const pack = { ...duck, item_count: '2' };
    f.goods = () => [pack];
    await startStock(f, overrides);
    const result = await stockRound(f);
    assert.equal(result.completed ?? 0, expected, JSON.stringify(overrides));
    if (expected) assert.equal(Number(result.rewards[0].count), expected * 2);
  }

  const f = fixture();
  f.facilities[0] = stockRoom('11', 1, 10);
  const pack = { ...duck, item_count: '2', limit_count: '5', bought_num: '4' };
  f.goods = () => [pack];
  await startStock(f);
  assert.equal((await stockRound(f)).completed, 1);
  assert.equal((await stockRound(f)).completed, 2);
  assert.equal((await stockRound(f)).skipped, true, 'shop limit stops further buy approvals');
  assert.equal(f.writes, 2);
});

test('an unavailable coop slot does not displace the shed turn, and either type can be enabled alone', async () => {
  for (const [coop, shed] of [[true, true], [true, false], [false, true]]) {
    const f = fixture();
    f.facilities[0] = { ...stockRoom('11', 1, 3), state: 2 };
    f.facilities.push(stockRoom('12', 2, 3));
    f.cubs.set('60001', 3);
    f.cubs.set('70001', 1);
    f.goods = () => [chick, sheep];
    await startStock(f, { stockCoop: coop, stockShed: shed });
    if (coop) assert.equal((await stockRound(f)).skipped, true);
    const result = await stockRound(f);
    if (!shed) assert.equal(result.skipped, true);
    else {
      assert.equal(result.action, 'place');
      assert.equal(f.facilities[2].ranch.animal_count, 1);
      // The observed vacancy gets a timed follow-up without an empty coop turn.
      const purchase = await stockRound(f);
      assert.equal(purchase.action, 'buy');
      assert.deepEqual(purchase.rewards.map(item => [item.id, item.count]), [['70001', '2']]);
      assert.equal((await stockRound(f)).action, 'place');
      assert.equal(f.facilities[2].ranch.animal_count, 3);
      assert.equal((await stockRound(f)).skipped, true);
      assert.equal(f.calls.filter(method => method === 'BuyGoods').length, 1);
    }
    assert.equal(f.cubs.get('60001'), 3);
  }
});

test('stock scheduler ignores unknown occupancy and missing compatible offers', async () => {
  for (const failure of ['missing ranch', 'missing occupants', 'unknown stage', 'conflicting capacity', 'no compatible goods', 'duplicate offer']) {
    const f = fixture();
    if (failure === 'missing ranch') delete f.facilities[0].ranch;
    if (failure === 'missing occupants') f.facilities[0].ranch.animals = [];
    if (failure === 'unknown stage') f.facilities[0].upgrade_state = 9;
    if (failure === 'conflicting capacity') Object.assign(f.facilities[0], { upgrade_state: 2, capacity: 5 });
    if (failure === 'no compatible goods') f.goods = () => [sheep];
    if (failure === 'duplicate offer') f.goods = () => [chick, { ...chick, price: '1' }];
    await startStock(f);
    assert.equal((await stockRound(f)).skipped, true, failure);
    assert.equal(f.writes, 0, failure);
  }
});

test('both prepare and execute check fresh stocking requirements before any dispatch', async () => {
  for (const changeAt of [2, 3]) {
    for (const change of ['new stock', 'filled room', 'best offer changes', 'currency reserve changes']) {
      const f = fixture();
      let reads = 0;
      let goods = [chick];
      f.goods = () => goods;
      f.onRead = method => {
        if (method === 'AllCells' && change === 'filled room' && reads + 1 === changeAt)
          f.facilities[0].ranch.capacity = 1;
        if (method !== 'GetBag' || ++reads !== changeAt) return;
        if (change === 'new stock') f.cubs.set('60002', 3);
        if (change === 'best offer changes') goods = [chick, duck];
        if (change === 'currency reserve changes') f.gold(34);
      };
      await startStock(f, change === 'currency reserve changes' ? { currencyReserve: 5 } : { stockBudgetMode: 'live', cubDailyLimit: 0, currencyDailyLimit: 0 });
      const result = await f.service.automate();
      assert.equal(result.code, 'RANCH_AUTOMATION_PAUSED', `${change} during read ${changeAt}: ${JSON.stringify(result)}`);
      assert.equal(f.writes, 0);
      assert.deepEqual((await f.service.getAutomation()).data.usage, {});
    }
  }
});

test('an unknown automatic purchase verifies inventory after restart and protects spending the same currency twice', async () => {
  const f = fixture();
  f.facilities.push(stockRoom('12', 2, 3));
  f.goods = () => [chick, sheep];
  await startStock(f, { stockShed: true, stockBudgetMode: 'live', cubDailyLimit: 0, currencyDailyLimit: 0 });
  f.timeout();
  const timedOut = await f.service.automate();
  assert.equal(timedOut.data.outcome, 'unknown');
  assert.equal(f.writes, 1);
  const before = f.calls.length;
  f.advance(86400000);
  f.service = f.make();
  assert.equal((await f.service.automate()).data.skipped, true);
  assert.deepEqual(f.calls.slice(before), ['AllCells', 'GetBag', 'ShopProfiles', 'ShopInfo']);
  assert.equal((await f.service.getOperation(timedOut.data.id)).data.outcome, 'replanned');
  assert.equal((await f.service.prepare('buy', { shopId: '5', goodsId: '10008', count: 1 })).code, 'RANCH_TARGET_HELD');
  assert.equal(f.writes, 1);
  const original = JSON.parse(fs.readFileSync(f.file)).quotes.find(row => row.id === timedOut.data.id);
  f.cubs.set(original.plan.expectedRewards[0].id, Number(original.plan.expectedRewards[0].count));
  await f.service.getState();
  assert.equal((await f.service.prepare('buy', { shopId: '5', goodsId: '10008', count: 1 })).ok, true);
  assert.equal(f.writes, 1);
});

test('automatic readbacks keep ambiguous tasks, sales, placements and cleaning scoped to their original targets', () => {
  const review = require('../src/services/ranch-own-operation-review');
  const quote = plan => ({ origin: '42:socket', autoRevision: 1, action: plan.action, plan });
  const room = { count: 1, hazards: [{ id: '71' }], animals: [] };
  const snapshot = { facilities: [{ id: '51', ranch: room }], tasksState: 'unavailable' };
  const raw = { bag: { physical_items: [{ id: '1070008', uid: '91', count: '5' }] } };
  const order = { action: 'sell', payload: { items: [{ id: '1070008', uid: '91', count: '1' }] }, costItems: [] };
  const sale = review.create({ ...quote(order), reviewLimits: review.capture(order, raw) }, {});
  assert.deepEqual(review.outstanding(sale, snapshot, raw), ['91']);
  assert.equal(review.blocks({ sale }, '99', order), false);
  assert.equal(review.blocks({ sale }, '42', order), true);
  raw.bag.physical_items[0].count = '4';
  assert.deepEqual(review.outstanding(sale, snapshot, raw), []);
  const goals = [
    review.create(quote({ action: 'place', marker: { ranchId: '51', occupied: 1 }, count: 1 }), {}),
    review.create(quote({ action: 'clean', resultKeys: ['51:3:71'] }), {}),
    review.create(quote({ action: 'claimTasks', payload: { ids: ['81'] } }), {}),
  ];
  assert.deepEqual(goals.map(guard => review.outstanding(guard, snapshot, raw)), [['51'], ['51:3:71'], undefined]);
  snapshot.tasksState = 'known'; snapshot.tasks = [{ id: '81', claimed: false }];
  assert.deepEqual(review.outstanding(goals[2], snapshot, raw), ['81']);
  room.count = 2; room.hazards = []; snapshot.tasks[0].claimed = true;
  assert.deepEqual(goals.map(guard => review.outstanding(guard, snapshot, raw)), [[], [], []]);
});

test('saved fixed cub purchases are bounded by compatible net vacancy and do not opt in to stock placement', async () => {
  const f = fixture();
  f.cubs.set('60002', 2);
  f.facilities.push(stockRoom('12', 2, 3));
  await startStock(f, { stockCoop: false, buyEnabled: true, goodsId: '10002', purchaseCount: 5 });
  const data = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  delete data.automation.policy.stockCoop;
  delete data.automation.policy.stockShed;
  delete data.automation.policy.buyMissingCubs;
  fs.writeFileSync(f.file, JSON.stringify(data));
  const purchase = await stockRound(f);
  assert.equal(purchase.action, 'buy');
  assert.equal(purchase.completed, 1);
  assert.equal((await stockRound(f)).skipped, true);
  assert.equal(f.writes, 1);
  assert.equal((await f.service.getAutomation()).data.policy.stockShed, false);
});

test('an explicitly authorized non-cub purchase keeps its order quantity with full facilities', async () => {
  const f = fixture();
  f.facilities[0] = stockRoom('11', 1, 1);
  f.goods = () => [{ ...chick, id: '10001', item_id: '7001' }];
  await startStock(f, { stockCoop: false, buyEnabled: true, shopId: '6', goodsId: '10001', purchaseCount: 2 });
  const result = await stockRound(f);
  assert.equal(result.action, 'buy');
  assert.equal(result.completed, 2);
  assert.deepEqual(result.rewards.map(item => [item.id, item.count]), [['7001', '2']]);
});

test('confirmed purchases exhaust the shared spend allowance before another stock purchase', async () => {
  const f = fixture();
  f.facilities[0] = stockRoom('11', 1, 5);
  f.facilities.push(stockRoom('12', 2, 5));
  f.goods = () => [chick, sheep];
  await startStock(f, { stockShed: true, currencyDailyLimit: 20 });
  assert.equal((await stockRound(f)).completed, 2);
  assert.equal((await stockRound(f)).action, 'place');
  assert.equal((await stockRound(f)).skipped, true);
  assert.equal((await stockRound(f)).skipped, true);
  assert.equal((await stockRound(f)).skipped, true);
  assert.equal(f.calls.filter(method => method === 'BuyGoods').length, 1);
  assert.deepEqual((await f.service.getAutomation()).data.usage, { 'buy:1007': '20', 'place:60001': '2' });
});

test('loss of automatic admission after reserving a stock order keeps the request unsent', async t => {
  const f = fixture();
  await startStock(f, { stockBudgetMode: 'live', cubDailyLimit: 0, currencyDailyLimit: 0 });
  const original = codec.encode;
  t.mock.method(codec, 'encode', (name, payload) => {
    const bytes = original(name, payload);
    if (name === codec.ROUTES.buy.request) f.allow(false);
    return bytes;
  });
  const result = await f.service.automate();
  assert.equal(result.data.outcome, 'not_sent');
  assert.equal(f.writes, 0);
  assert.equal(f.calls.includes('BuyGoods'), false);
  assert.equal((await f.service.getAutomation()).data.usage['buy:1007'], '0');
});

test('coop and shed can place only existing cubs with a zero purchase budget, then resume after inventory arrives', async () => {
  const f = fixture();
  f.facilities.push(stockRoom('12', 2, 3));
  f.cubs.set('60001', 1);
  await startStock(f, { stockShed: true, buyMissingCubs: false, stockBudgetMode: 'live', cubDailyLimit: 0, currencyDailyLimit: 0 });
  assert.equal((await stockRound(f)).action, 'place');
  assert.equal((await stockRound(f)).skipped, true);
  f.cubs.set('70001', 1);
  assert.equal((await stockRound(f)).skipped, true);
  assert.equal((await stockRound(f)).action, 'place');
  assert.equal(f.facilities[2].ranch.animal_count, 1);
  assert.equal(f.calls.includes('ShopInfo'), false);
  assert.equal(f.calls.includes('BuyGoods'), false);
});

test('live stock mode buys only what current vacancies, available tickets and shop limits allow', async () => {
  for (const { vacancies, tickets, remaining, count } of [
    { vacancies: 3, tickets: 20, remaining: 5, count: 1 },
    { vacancies: 8, tickets: 25, remaining: 5, count: 2 },
    { vacancies: 8, tickets: 80, remaining: 1, count: 1 },
    { vacancies: 8, tickets: 9, remaining: 5, count: 0 },
  ]) {
    const f = fixture();
    f.facilities[0] = stockRoom('11', 1, vacancies);
    f.gold(tickets);
    const pack = { ...duck, item_count: '2', limit_count: '5', bought_num: String(5 - remaining) };
    f.goods = () => [pack];
    await startStock(f, { stockBudgetMode: 'live', cubDailyLimit: 0, currencyDailyLimit: 0 });
    const result = await stockRound(f);
    assert.equal(result.completed ?? 0, count);
    if (count) {
      assert.equal(result.action, 'buy');
      assert.deepEqual(result.costs.map(item => [item.id, item.count]), [['1007', String(count * 10)]]);
      assert.equal((await stockRound(f)).completed, count * 2);
    }
    assert.equal((await stockRound(f)).skipped, true);
  }
});

test('live stock buys the highest affordable unlocked tier with verified shop level conditions', async () => {
  const f = fixture();
  f.gold(1100);
  f.goods = () => [
    { ...chick, price: '2', conds: [{ type: 3, param: '1' }] },
    { ...duck, price: '1080', conds: [{ type: 3, param: '3' }] },
    { ...duck, id: '10004', item_id: '60003', price: '2712', conds: [{ type: 3, param: '9' }] },
  ];
  await startStock(f, { stockBudgetMode: 'live', cubDailyLimit: 0, currencyDailyLimit: 0 });
  const result = await stockRound(f);
  assert.equal(result.action, 'buy');
  assert.equal(result.completed, 1);
  assert.deepEqual(result.rewards.map(item => [item.id, item.count]), [['60002', '1']]);
  assert.equal(result.costs[0].count, '1080');
});

test('a persisted stocking policy without a mode reloads as manual and keeps its previous budget', async () => {
  const f = fixture();
  f.facilities[0] = stockRoom('11', 1, 5);
  await startStock(f, { cubDailyLimit: 3, currencyDailyLimit: 10 });
  const data = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  delete data.automation.policy.stockBudgetMode;
  fs.writeFileSync(f.file, JSON.stringify(data));
  f.service = f.make();
  const policy = (await f.service.getAutomation()).data.policy;
  assert.equal(policy.stockBudgetMode, 'manual');
  assert.equal(policy.cubDailyLimit, 3);
  assert.equal(policy.currencyDailyLimit, 10);
  assert.equal((await stockRound(f)).completed, 1);
  assert.equal((await stockRound(f)).action, 'place');
  assert.equal((await stockRound(f)).skipped, true);
});

test('selecting live stock preserves manual quota semantics for existing fixed actions', async () => {
  const f = fixture();
  f.facilities[0] = stockRoom('11', 1, 4);
  const food = { ...chick, id: '10001', item_id: '7001' };
  f.goods = () => [food, chick];
  await startStock(f, { stockBudgetMode: 'live', cubDailyLimit: 0, currencyDailyLimit: 10, buyEnabled: true,
    shopId: '6', goodsId: food.id, purchaseCount: 2 });
  assert.equal((await stockRound(f)).skipped, true, 'fixed purchase retains its manual quota');
  assert.equal((await stockRound(f)).completed, 4, 'stock purchase is capped by live vacancy');
  assert.equal((await f.service.getAutomation()).data.usage['buy:1007'], '40');
});

test('inventory-only stock owns the coop, including when two same-type fixed rules are retained with no quotas', async () => {
  const f = fixture();
  f.cubs.set('60002', 1);
  const policy = { ...stockPolicy, stockBudgetMode: 'live', buyMissingCubs: false, cubDailyLimit: 0, currencyDailyLimit: 0,
    placeEnabled: true, ranchId: '11', cubId: '60001', buyEnabled: true, goodsId: '10002' };
  const saved = await f.service.setAutomation(policy);
  assert.equal(saved.ok, true, saved.error);
  assert.equal(saved.data.targetTypes.cubs['60002'], 1);
  assert.equal(saved.data.targetTypes.goods['10008'], 2);
  assert.equal(saved.data.targetTypes.goods['10001'], undefined);
  assert.deepEqual((await f.service.getAutomation()).data.targetTypes, saved.data.targetTypes);
  for (const [name, value] of Object.entries(policy)) assert.equal(saved.data.policy[name], value, name);
  f.advance(30000);
  const buy = { shopId: '5', goodsId: '10002', count: 1 };
  const place = { ranchId: '11', itemId: '60001', count: 1 };
  assert.equal((await f.service.prepare('buy', buy, saved.data.revision)).code, 'RANCH_AUTOMATION_PAUSED');
  assert.equal((await f.service.prepare('place', place, saved.data.revision)).code, 'RANCH_AUTOMATION_PAUSED');
  assert.deepEqual(f.calls, []);
  assert.equal((await stockRound(f)).action, 'place');
  assert.equal((await stockRound(f)).skipped, true);
  assert.equal((await stockRound(f)).skipped, true);
  assert.equal(f.calls.includes('ShopInfo'), false);

  const parked = await f.service.setAutomation({ ...policy, stockCoop: false });
  assert.equal(parked.ok, true, parked.error);
  assert.equal(parked.data.policy.placeEnabled, true);
  assert.equal(parked.data.policy.buyEnabled, true);
  f.service = f.make();
  f.advance(30000);
  f.calls.length = 0;
  assert.equal((await stockRound(f)).skipped, true);
  assert.deepEqual(f.calls, []);
  assert.equal(f.writes, 1);
});

test('turning off coop ownership restores valid fixed purchase and placement without reselecting their targets', async () => {
  const f = fixture();
  f.facilities[0] = stockRoom('11', 1, 3);
  const policy = { ...stockPolicy, stockBudgetMode: 'live', buyMissingCubs: false,
    placeEnabled: true, cubId: '60001', ranchId: '11', buyEnabled: true, goodsId: '10002' };
  await startStock(f, policy);
  assert.equal((await stockRound(f)).skipped, true);
  assert.equal(f.calls.includes('ShopInfo'), false);

  const restored = await f.service.setAutomation({ ...policy, stockCoop: false });
  assert.equal(restored.ok, true, restored.error);
  f.advance(30000);
  assert.equal((await stockRound(f)).skipped, true, 'fixed placement waits for inventory');
  assert.equal((await stockRound(f)).action, 'buy');
  assert.equal((await stockRound(f)).action, 'place');
  assert.equal(f.facilities[0].ranch.animal_count, 1);
});

test('coop ownership leaves fixed shed rules and purchases of feed eligible', async () => {
  const f = fixture();
  f.facilities.push(stockRoom('12', 2, 4));
  f.cubs.set('70001', 1);
  f.goods = () => [sheep];
  const policy = { ...stockPolicy, stockBudgetMode: 'live', buyMissingCubs: false,
    placeEnabled: true, cubId: '70001', ranchId: '12', buyEnabled: true, goodsId: '10008', purchaseCount: 2 };
  await startStock(f, policy);
  assert.equal((await stockRound(f)).action, 'place');
  const shedPurchase = await stockRound(f);
  assert.equal(shedPurchase.action, 'buy');
  assert.equal(shedPurchase.rewards[0].id, '70001');
  const food = { ...chick, id: '10001', item_id: '7001' };
  f.goods = () => [food];
  const saved = await f.service.setAutomation({ ...policy, placeEnabled: false, shopId: '6', goodsId: food.id });
  assert.equal(saved.ok, true, saved.error);
  f.advance(120000);
  let purchase = await stockRound(f);
  if (purchase.skipped) purchase = await stockRound(f);
  assert.equal(purchase.action, 'buy');
  assert.equal(purchase.rewards[0].id, '7001');
});

test('claiming a type during a fixed action preflight prevents dispatch without affecting a one-off manual quote', async () => {
  for (const action of ['buy', 'place']) {
    for (const phase of ['prepare', 'execute']) {
      const f = fixture();
      f.cubs.set('60001', 1);
      const policy = { ...stockPolicy, stockCoop: false, stockBudgetMode: 'live', buyMissingCubs: false,
        placeEnabled: true, cubId: '60001', ranchId: '11', buyEnabled: true, goodsId: '10002' };
      const saved = await f.service.setAutomation(policy);
      const input = action === 'buy' ? { shopId: '5', goodsId: '10002', count: 1 } : { ranchId: '11', itemId: '60001', count: 1 };
      const prepare = () => f.service.prepare(action, input, saved.data.revision);
      const pending = phase === 'execute' ? await prepare() : null;
      if (pending) assert.equal(pending.ok, true, pending.error);
      f.onRead = async method => {
        if (method !== (action === 'buy' ? 'ShopInfo' : 'GetBag')) return;
        f.onRead = null;
        const edited = await f.service.setAutomation({ ...policy, stockCoop: true });
        assert.equal(edited.ok, true, edited.error);
      };
      const blocked = pending ? await f.service.execute(pending.data.id) : await prepare();
      assert.equal(blocked.code, 'RANCH_AUTOMATION_PAUSED');
      assert.equal(f.writes, 0);
      const manual = await f.service.prepare(action, input);
      assert.equal(manual.ok, true, manual.error);
      assert.equal((await f.service.execute(manual.data.id)).data.outcome, 'confirmed');
      assert.equal(f.writes, 1);
    }
  }
});

test('stock places the highest confirmed tier across stacks, selecting the room that fits the most per operation', async () => {
  const f = fixture();
  f.facilities[0] = stockRoom('11', 1, 1);
  f.facilities.push(stockRoom('13', 1, 4));
  f.cubs.set('60002', 5);
  f.cubs.set('60001', 3);
  f.goods = () => [
    { ...duck, conds: [{ type: 3, param: '2' }] },
    { ...chick, conds: [{ type: 3, param: '4' }] },
  ];
  await startStock(f, { stockBudgetMode: 'live', buyMissingCubs: false });
  const placed = await stockRound(f);
  assert.equal(placed.action, 'place');
  assert.equal(placed.completed, 3);
  assert.equal(placed.costs[0].id, '60001');
  assert.equal(f.facilities[0].ranch.animal_count, 0);
  assert.equal(f.facilities[2].ranch.animal_count, 3);
  assert.equal(f.calls.filter(call => call === 'ShopInfo').length, 3, 'discovery and both checks use fresh shop tier data');
  assert.deepEqual(f.leases, [7, 7, 10], 'scene limits cover shop reads in all three stages');
  f.calls.length = 0;
  assert.equal((await stockRound(f)).costs[0].id, '60002');
  assert.equal(f.calls.includes('ShopInfo'), false, 'one inventory type needs no shop lookup');
});

test('stock rechecks changing inventory tiers before placement without sending the earlier candidate', async () => {
  const f = fixture();
  f.cubs.set('60002', 2);
  f.cubs.set('60001', 2);
  let reads = 0;
  f.goods = () => {
    reads++;
    return [
      { ...duck, conds: [{ type: 3, param: reads < 3 ? '2' : '5' }] },
      { ...chick, conds: [{ type: 3, param: '4' }] },
    ];
  };
  await startStock(f, { stockBudgetMode: 'live', buyMissingCubs: false });
  const rejected = await f.service.automate();
  assert.equal(rejected.code, 'RANCH_AUTOMATION_PAUSED');
  assert.equal(reads, 3);
  assert.equal(f.calls.includes('PlaceAnimal'), false);
});

test('a manual cub preview reserves its type until confirmation or expiry, while other facilities may restock', async () => {
  for (const settle of ['confirm', 'expire']) {
    const f = fixture();
    f.cubs.set('60001', 2);
    await startStock(f, { stockBudgetMode: 'live', buyMissingCubs: false });
    const manual = await f.service.prepare('place', { ranchId: '11', itemId: '60001', count: 1 });
    assert.equal(manual.ok, true);
    f.calls.length = 0;
    assert.equal((await f.service.automate()).data.skipped, true);
    assert.deepEqual(f.calls, [], 'no scene read or competing write while the owner reviews the same type');
    if (settle === 'confirm') assert.equal((await f.service.execute(manual.data.id)).data.completed, 1);
    else f.advance(manual.data.validForMs + 1);
    assert.equal((await f.service.automate()).data.completed, settle === 'confirm' ? 1 : 2);
  }

  const f = fixture();
  f.facilities.push(stockRoom('12', 2, 2));
  f.cubs.set('70001', 1);
  await startStock(f, { stockCoop: true, stockShed: true, stockBudgetMode: 'live' });
  const manual = await f.service.prepare('buy', { shopId: '5', goodsId: '10002', count: 1 });
  assert.equal(manual.ok, true);
  const result = await f.service.automate();
  assert.equal(result.data.action, 'place');
  assert.equal(result.data.costs[0].id, '70001');
  assert.equal(f.calls.includes('BuyGoods'), false);
});

function ranchLogs(t) {
  const records = [];
  const { setLogHook } = require('../src/utils/utils');
  setLogHook((tag, message, isWarn, meta) => records.push({ tag, message, isWarn, meta }));
  t.after(() => setLogHook(null));
  return records;
}

test('automation logs confirmed purchases with true receipt data and skips manual, replayed, and unrelated shared turns', async t => {
  const records = ranchLogs(t);
  const f = fixture();
  await startStock(f, { stockBudgetMode: 'live', cubDailyLimit: 0, currencyDailyLimit: 0 });
  assert.equal(records.length, 0);
  const result = await f.service.automate();
  assert.equal(result.data.outcome, 'confirmed');
  const [entry] = records;
  assert.equal(records.length, 1);
  assert.equal(entry.tag, '牧场');
  assert.equal(entry.isWarn, false);
  assert.equal(entry.meta.automationCategory, 'ranch');
  assert.equal(entry.meta.event, 'ranch_automation_action');
  assert.equal(entry.meta.action, 'buy');
  assert.equal(entry.meta.completed, 3);
  assert.equal(entry.meta.result, 'confirmed');
  assert.deepEqual(entry.meta.costs, [{ name: '金券', count: '30' }]);
  assert.deepEqual(entry.meta.rewards, [{ name: '鸡幼崽', count: '3' }]);
  assert.match(entry.message, /自动购买.*鸡幼崽.*3\/3.*金券×30.*鸡幼崽×3/);
  assert.equal((await f.service.execute(result.data.id)).data.replayed, true);
  for (let tick = 0; tick < 3; tick++) {
    f.advance(30000);
    assert.equal((await f.service.automate(tick % 2 ? 'help' : 'steal')).data.skipped, true);
  }
  const manual = await f.service.prepare('buy', { shopId: '5', goodsId: '10002', count: 1 });
  assert.equal((await f.service.execute(manual.data.id)).data.outcome, 'confirmed');
  assert.equal(records.length, 1);
});

test('automatic harvest names reviewed rewards with exact receipt counts and logs confirmation once', async t => {
  const records = ranchLogs(t);
  const f = fixture();
  const rewards = [
    { id: '1065003', count: '5', name: '巨大鹅蛋', image: '/game-config/seed_images_named/1065003_official.png' },
    { id: '1065010', count: '9007199254740993', name: '巨大鼹鼠崽', image: '/game-config/seed_images_named/1065010_official.png' },
    { id: '2065003', count: '2', name: '巨大鹅', image: '/game-config/seed_images_named/2065003_official.png' },
  ];
  f.mutateReply = reply => ({
    ...reply,
    op_results: reply.op_results.map(row => ({
      ...row, rewards: rewards.map(({ id, count }) => ({ id, count })),
    })),
  });
  await setOnlyAutomation(f, { harvest: true });
  const result = await f.service.automate();
  assert.equal(result.data.outcome, 'confirmed');
  assert.deepEqual(result.data.rewards, rewards.map(row => ({
    ...row, image: `/game-config/seed_images_named/${row.id}_official.png`,
  })));
  const actions = () => records.filter(row => row.meta?.event === 'ranch_automation_action');
  assert.equal(actions().length, 1);
  const [entry] = actions();
  assert.equal(entry.tag, '牧场');
  assert.equal(entry.isWarn, false);
  assert.equal(entry.meta.action, 'harvest');
  assert.equal(entry.meta.result, 'confirmed');
  assert.equal(entry.meta.completed, 1);
  assert.equal(entry.meta.requested, 1);
  assert.deepEqual(entry.meta.rewards, rewards.map(({ name, count }) => ({ name, count })));
  assert.match(entry.message, /自动收获.*巨大鹅蛋×5.*巨大鼹鼠崽×9007199254740993.*巨大鹅×2/);
  assert.equal((await f.service.execute(result.data.id)).data.replayed, true);
  assert.equal((await f.service.automate('help')).data.skipped, true);
  f.facilities[0].ranch.animals[0].can_harvest = false;
  f.advance(120000);
  assert.equal((await f.service.automate()).data.skipped, true);
  assert.equal(f.calls.filter(method => method === 'HarvestRanch').length, 1);
  assert.equal(f.writes, 1);
  assert.equal(actions().length, 1);
});

test('automation logs true partial amounts and automatically rechecks harvest without another action entry', async t => {
  const records = ranchLogs(t);
  const f = fixture();
  f.facilities[0].ranch.animals.push({ ranch_inst_id: '11', animal_inst_id: 8, animal_id: '60001', can_harvest: true });
  f.mutateReply = reply => ({ ...reply, op_results: reply.op_results.map(item => ({ ...item,
    rewards: [{ id: '2060001', count: '2' }], costs: [{ id: '7001', count: '1' }] })) });
  await startStock(f, { stockCoop: false, harvest: true });
  const result = await f.service.automate();
  assert.equal(result.data.outcome, 'partial');
  assert.equal(records.length, 1);
  assert.equal(records[0].meta.result, 'partial');
  assert.equal(records[0].meta.completed, 1);
  assert.equal(records[0].meta.requested, 2);
  assert.deepEqual(records[0].meta.rewards.map(item => item.count), ['2']);
  assert.deepEqual(records[0].meta.costs, [{ name: '牧草', count: '1' }]);
  assert.match(records[0].message, /部分确认.*自动复查/);
  f.advance(120000);
  assert.equal((await f.service.automate()).data.skipped, true);
  assert.equal((await f.service.getOperation(result.data.id)).data.outcome, 'replanned');
  assert.equal(records.length, 1);
});

test('automation distinguishes unknown, proven unsent, and preflight error without leaking upstream diagnostics', async t => {
  const records = ranchLogs(t);
  for (const outcome of ['unknown', 'not_sent', 'error']) {
    const f = fixture();
    await startStock(f, { stockBudgetMode: 'live' });
    if (outcome === 'unknown') f.timeout();
    else if (outcome === 'not_sent') f.rejectUnsent = true;
    else {
      let reads = 0;
      f.onRead = method => {
        if (method === 'ShopInfo' && ++reads === 2) throw new Error('internal fixture upstream detail');
      };
    }
    const result = await f.service.automate();
    const entry = records.at(-1);
    if (outcome === 'error') assert.equal(result.ok, false);
    else assert.equal(result.data.outcome, outcome);
    assert.equal(entry.meta.event, 'ranch_automation_action');
    assert.equal(entry.meta.result, outcome);
    assert.equal(entry.meta.action, 'buy');
    assert.equal(entry.meta.completed, 0);
    assert.deepEqual(entry.meta.costs, []);
    assert.deepEqual(entry.meta.rewards, []);
    assert.equal(entry.isWarn, true);
    if (outcome === 'unknown') {
      assert.match(entry.message, /回执未确认.*自动复查/);
      f.advance(86400000);
      assert.equal((await f.make().automate()).data.skipped, true);
      assert.equal((await f.service.getOperation(result.data.id)).data.outcome, 'replanned');
      assert.equal(records.length, 1);
    }
  }
  assert.equal(records.length, 3);
  assert.ok(!JSON.stringify(records).includes('internal fixture upstream detail'));
});

test('enabled due rounds report concrete stop reasons only when the reason changes', async t => {
  const records = ranchLogs(t);
  const f = fixture();
  f.facilities[0] = stockRoom('11', 1, 3);
  f.gold(0);
  await startStock(f, { stockBudgetMode: 'live' });
  assert.equal((await stockRound(f)).skipped, true);
  assert.equal((await stockRound(f)).skipped, true);
  assert.deepEqual(records.map(row => row.meta.reason), ['insufficient_balance']);
  f.service = f.make();
  assert.equal((await stockRound(f)).skipped, true);
  assert.deepEqual(records.map(row => row.meta.reason), ['insufficient_balance', 'insufficient_balance']);
  f.gold(100);
  f.goods = () => [{ ...chick, limit_count: '1', bought_num: '1' }];
  assert.equal((await stockRound(f)).skipped, true);
  assert.equal((await stockRound(f)).skipped, true);
  f.goods = () => [];
  assert.equal((await stockRound(f)).skipped, true);
  f.cubs.set('60001', 3);
  assert.equal((await stockRound(f)).action, 'place');
  assert.equal(records.at(-1).meta.action, 'place');
  for (const part of ['自动放养', '窝', '鸡幼崽', '3/3']) assert.ok(records.at(-1).message.includes(part));
  assert.equal((await stockRound(f)).skipped, true);
  assert.equal((await stockRound(f)).skipped, true);
  assert.deepEqual(records.filter(row => row.meta.event === 'ranch_automation_status').map(row => row.meta.reason),
    ['insufficient_balance', 'insufficient_balance', 'shop_limit', 'no_product', 'full']);
  const saved = await f.service.setAutomation({ ...stockPolicy, enabled: false });
  assert.equal(saved.ok, true, saved.error);
  const previous = records.length;
  assert.equal((await stockRound(f)).skipped, true);
  assert.equal(records.length, previous);
});

function cancelViaRoute(f) {
  const { createActivityReadCache } = require('../src/controllers/activity-read-cache');
  const { registerAdminRanchRoutes } = require('../src/controllers/admin-ranch-routes');
  const routes = new Map();
  const id = 'account-a';
  registerAdminRanchRoutes({
    app: { get() {}, post: (route, handler) => routes.set(route, handler) },
    getAccountIdFromRequest: () => id, canAccessAccount: () => true,
    provider: {
      isAccountRunning: () => true,
      getStatus: () => ({ connection: { connected: false } }),
      getGamePanelReadScope: () => JSON.stringify([id, 'binding', 1, 'host', 1, 1, 1]),
      cancelRanchAction: (account, quote) => {
        assert.equal(account, id);
        return f.service.cancel(quote);
      },
    },
    activityReader: createActivityReadCache(),
    sendProviderError: (_res, error) => { throw error; },
  });
  return async quoteId => {
    const res = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
    await routes.get('/api/ranch/cancel')({ body: { quoteId } }, res);
    return { code: res.code, body: res.body };
  };
}

test('cancel over the offline worker route returns the reserved type to an already-due stock round', async () => {
  const f = fixture();
  f.cubs.set('60001', 2);
  await startStock(f, { stockBudgetMode: 'live', buyMissingCubs: false });
  const quote = await f.service.prepare('place', { ranchId: '11', itemId: '60001', count: 1 });
  assert.equal(quote.ok, true);
  assert.equal((await f.service.automate()).data.skipped, true);
  assert.equal(f.writes, 0);
  const cancel = cancelViaRoute(f);
  const calls = f.calls.length;
  assert.deepEqual(await cancel(quote.data.id), { code: 200, body: { ok: true, data: { cancelled: true } } });
  assert.equal((await cancel(quote.data.id)).code, 409);
  assert.equal(f.calls.length, calls);
  assert.equal(f.writes, 0);
  const reopened = f.make();
  assert.equal((await reopened.execute(quote.data.id)).data.outcome, 'not_sent');
  assert.equal(f.writes, 0);
  const resumed = await f.service.automate();
  assert.equal(resumed.data.outcome, 'confirmed');
  assert.equal(resumed.data.costs[0].id, '60001');
  assert.equal(resumed.data.completed, 2);
  assert.equal(f.writes, 1);
});

test('cancel over the offline worker route wins before dispatch during an execute preflight', async () => {
  const f = fixture(); const id = await quoteBuy(f); const cancel = cancelViaRoute(f);
  let started, resume;
  const entered = new Promise(resolve => { started = resolve; });
  const paused = new Promise(resolve => { resume = resolve; });
  f.onRead = async method => { if (method === 'GetBag') { started(); await paused; } };
  const running = f.service.execute(id);
  await entered;
  try {
    assert.equal((await cancel(id)).code, 200);
    assert.equal(f.writes, 0);
  } finally { resume(); }
  assert.equal((await running).data.outcome, 'not_sent');
  assert.equal(f.writes, 0);
});

for (const outcome of ['unknown', 'confirmed']) {
  test(`cancel preserves a dispatched ${outcome} operation and its durable budget`, async () => {
    const f = fixture(); const cancel = cancelViaRoute(f);
    await startStock(f, { stockBudgetMode: 'live' });
    if (outcome === 'unknown') f.timeout();
    let inFlightCancel;
    f.beforeWrite(() => {
      const pending = JSON.parse(fs.readFileSync(f.file, 'utf8'));
      const usage = pending.automation.usage;
      assert.equal(pending.lastOperation.outcome, 'pending');
      assert.ok(BigInt(usage['buy:1007']) > 0n);
      inFlightCancel = cancel(pending.lastOperation.id);
    });
    const result = await f.service.automate();
    assert.equal(result.data.outcome, outcome);
    assert.equal((await inFlightCancel).code, 409);
    assert.equal(f.writes, 1);
    const before = fs.readFileSync(f.file, 'utf8');
    assert.ok(BigInt(JSON.parse(before).automation.usage['buy:1007']) > 0n);
    assert.equal((await cancel(result.data.id)).code, 409);
    assert.equal(fs.readFileSync(f.file, 'utf8'), before);
    assert.equal((await f.make().execute(result.data.id)).data.outcome, outcome);
    assert.equal(f.writes, 1);
  });
}

test('cancel preserves a partial operation and the existing spend ledger', async () => {
  const f = fixture();
  await startStock(f, { stockBudgetMode: 'live' });
  assert.equal((await f.service.automate()).data.outcome, 'confirmed');
  const room = f.facilities[0].ranch;
  room.animals.push({ ...room.animals[0], animal_inst_id: 8 });
  room.animal_count = 2;
  const quote = await f.service.prepare('produce', { all: true });
  assert.equal(quote.ok, true, quote.error);
  assert.equal(quote.data.count, 2);
  assert.equal((await f.service.execute(quote.data.id)).data.outcome, 'partial');
  const before = fs.readFileSync(f.file, 'utf8');
  assert.ok(BigInt(JSON.parse(before).automation.usage['buy:1007']) > 0n);
  assert.equal((await cancelViaRoute(f)(quote.data.id)).code, 409);
  assert.equal(fs.readFileSync(f.file, 'utf8'), before);
  assert.equal((await f.make().execute(quote.data.id)).data.outcome, 'partial');
  assert.equal(f.writes, 2);
});


const ranchProduct = (uid, count, price, flags = {}) => ({
  id: '1060001', uid, count, show: { sells: [{ id: '1007', count: price }] }, ...flags,
});

test('牧场批量出售跳过锁定、条件及非产物堆栈，按实际 UID 和报价确认一次', async () => {
  const f = fixture();
  const first = ranchProduct('9007199254741001', '3', '2');
  const second = ranchProduct('9007199254741002', '2', '4');
  f.products.push(first, second, ranchProduct('9007199254741003', '9', '8', { is_locked: true }),
    ranchProduct('9007199254741004', '6', '3', { show: { sells: [{ id: '1007', count: '5' }], sell_cond: [{ type: 'synthetic' }] } }),
    ranchProduct('9007199254741005', '4', '2', { id: '7001' }));
  const snapshot = await f.service.getState('animals');
  assert.deepEqual(snapshot.data.inventory.filter(row => row.canSell).map(row => row.uid), [first.uid, second.uid]);
  const quote = await f.service.prepare('sell', { all: true });
  assert.equal(quote.ok, true, quote.error);
  assert.deepEqual(quote.data.costItems.map(row => [row.id, row.count]), [['1060001', '5']]);
  assert.deepEqual(quote.data.expectedRewards.map(row => [row.id, row.count]), [['1007', '14']]);
  assert.equal(f.writes, 0);
  second.show.sells[0].count = '5';
  assert.equal((await f.service.execute(quote.data.id)).code, 'RANCH_STATE_CHANGED');
  assert.equal(f.writes, 0);
  second.show.sells[0].count = '4';
  const result = await f.service.execute(quote.data.id);
  assert.equal(result.data.outcome, 'confirmed', JSON.stringify({ message: result.data.message, writes: f.writes }));
  assert.deepEqual(result.data.rewards.map(row => [row.id, row.count]), [['1007', '14']]);
  assert.deepEqual(f.products.map(row => row.count), ['0', '0', '9', '6', '4']);
  assert.equal((await f.make().execute(quote.data.id)).data.replayed, true);
  assert.equal(f.writes, 1);
});

test('单批出售只提交确认数量，回执 UID 不匹配时保留未知并拒绝重发', async () => {
  const f = fixture();
  const item = ranchProduct('9007199254741001', '5', '3');
  f.products.push(item);
  const input = { uid: item.uid, itemId: item.id, count: 2 };
  const invalid = await f.service.prepare('sell', { ...input, itemId: '2060001' });
  assert.equal(invalid.code, 'RANCH_STATE_CHANGED');
  const quote = await f.service.prepare('sell', input);
  assert.equal(quote.ok, true, quote.error);
  assert.equal(quote.data.expectedRewards[0].count, '6');
  f.mutateReply = reply => ({ ...reply, sell_items: [{ ...reply.sell_items[0], uid: '9007199254741002' }] });
  const result = await f.service.execute(quote.data.id);
  assert.equal(result.data.outcome, 'unknown');
  assert.equal(item.count, '3');
  assert.equal((await f.make().execute(quote.data.id)).data.replayed, true);
  assert.equal((await f.make().prepare('sell', input)).code, 'RANCH_RESULT_UNCONFIRMED');
  assert.equal(f.writes, 1);
});


test('出售鸡蛋任务只卖进度缺口，进度延迟期间复查且不再次出售', async () => {
  const f = fixture();
  const task = { id: '300006', desc: '出售鸡蛋', progress: '1', total_progress: '3', task_type: 4, is_unlocked: true };
  f.tasks.push(task);
  f.products.push(ranchProduct('9007199254741001', '15', '1'));
  const policy = (await f.service.getAutomation()).data.policy;
  await f.service.setAutomation({ ...policy, enabled: true, eggSale: true });
  f.advance(31000);
  const result = await f.service.automate();
  assert.equal(result.data.outcome, 'unknown', result.error);
  assert.equal(result.data.taskSaleReceipt, true);
  assert.equal(f.products[0].count, '13');
  assert.equal((await f.service.acknowledge(result.data.id)).code, 'RANCH_AUTO_RECONCILING');
  await f.service.automate();
  assert.equal(f.calls.filter(method => method === 'Sell').length, 1);
  task.progress = '3';
  f.advance(31000);
  await f.service.automate();
  const snapshot = (await f.service.getState('tasks')).data;
  assert.equal(snapshot.lastOperation.outcome, 'confirmed');
  assert.equal(snapshot.tasks[0].canClaim, true);
  assert.equal(f.calls.filter(method => method === 'Sell').length, 1);
});

test('opening the ranch friend panel reports only the unlocked task and remembers server confirmation', async () => {
  const f = fixture();
  const task = { id: '300008', desc: '打开好友面板', task_type: 4, total_progress: '1', progress: '0', is_unlocked: false };
  f.tasks = [task];
  assert.deepEqual(await f.service.reportFriendPanel(), { ok: true, data: { completed: false } });
  assert.deepEqual(f.calls, ['TaskInfo']);
  task.is_unlocked = true;
  assert.deepEqual(await f.service.reportFriendPanel(), { ok: true, data: { completed: true } });
  assert.deepEqual(f.calls, ['TaskInfo', 'TaskInfo', 'ClientReportProgress']);
  assert.deepEqual(await f.make().reportFriendPanel(), { ok: true, data: { completed: true } });
  assert.equal(f.calls.length, 3);
});

test('opening the ranch friend panel reads back after an unknown report before it can send again', async () => {
  const f = fixture();
  f.tasks = [{ id: '300008', task_type: 4, total_progress: '1', progress: '0', is_unlocked: true }];
  f.timeout();
  assert.equal((await f.service.reportFriendPanel()).ok, false);
  assert.deepEqual(await f.make().reportFriendPanel(), { ok: true, data: { completed: false } });
  f.tasks[0].progress = '1';
  assert.deepEqual(await f.make().reportFriendPanel(), { ok: true, data: { completed: true } });
  assert.equal(f.calls.filter(method => method === 'ClientReportProgress').length, 1);
});

for (const type of [1, 2]) {
  test(`active facility type ${type} uses current vacancies while upgrade awaits completion`, async () => {
    const f = fixture();
    f.facilities[0] = { ...stockRoom('11', type, 2), upgrade_state: 2, upgrade_end_time: '1799999999' };
    f.cubs.set(type === 1 ? '60001' : '70001', 5);
    await startStock(f, { stockCoop: type === 1, stockShed: type === 2 });
    const result = await stockRound(f);
    assert.equal(result.action, 'place');
    assert.equal(result.completed, 2);
    assert.equal(f.writes, 1);
  });
}

test('unknown ranch clocks get one jittered scouting deadline, independent of help or status reads', async () => {
  const f = fixture();
  f.wallNow = f.time;
  f.friendRoster.push({ gid: '73' });
  f.randomInterval = (min, max) => min + (max - min) / 4;
  await setOnlyAutomation(f, { friendSteal: true, friendClean: true });
  const started = f.time();
  const first = f.service.schedule();
  assert.equal(first.partial, true);
  assert.equal(first.knownStealAt, Infinity);
  assert.equal(first.stealAt, started + 1100);
  f.advance(100);
  assert.equal(f.service.schedule().stealAt, first.stealAt);
  await f.service.automate('help');
  assert.equal(f.service.schedule().stealAt, first.stealAt, 'help cannot postpone the planned ranch visit');
  f.advance(first.stealAt - f.time());
  await f.service.automate('steal');
  const next = f.service.schedule();
  assert.equal(next.stealAt, f.time() + 345000);
  assert.equal(next.knownStealAt, Infinity, 'an exploratory visit is never reported as a known maturity');
  await setOnlyAutomation(f, { friendClean: true, friendSteal: false });
  assert.equal(f.service.schedule().steal, false);
  assert.equal(f.service.schedule().stealAt, Infinity);
});

test('changing the fallback to one minute and clearing it only reschedules unknown ranch times', async () => {
  const f = fixture();
  f.wallNow = f.time;
  f.randomInterval = min => min;
  f.friendRoster.push({ gid: '73' });
  await setOnlyAutomation(f, { friendSteal: true, friendClean: true });
  await f.service.automate('steal');
  assert.equal(f.service.schedule().stealAt, f.time() + 300000);
  f.rediscoveryMinutes = 1;
  const due = f.time() + 60000;
  assert.equal(f.service.schedule().stealAt, due);
  f.advance(5000);
  await f.service.automate('help');
  assert.equal(f.service.schedule().stealAt, due);
  f.advance(55000);
  await f.service.automate('steal');
  assert.equal(f.friendVisits.at(-1), '73');
  assert.equal(f.service.schedule().stealAt, due + 60000);
  f.rediscoveryMinutes = null;
  assert.equal(f.service.schedule().stealAt, due + 300000);
});

test('a stale ranch hint and the previous shelf do not postpone another friend or hide replenishment', async () => {
  const f = fixture();
  f.wallNow = f.time;
  f.rediscoveryMinutes = 1;
  f.friendHosts.push('74');
  const hint = { canSteal: true, observedAt: f.time() };
  f.friendRoster.push({ gid: '73', ranchSummary: hint }, { gid: '74' });
  await setOnlyAutomation(f, { friendSteal: true });
  const due = f.time() + 10000;
  const lot = { item_id: '1060001', can_steal: true, remain_num: '3' };
  f.onRead = method => {
    if (method !== 'GetRanchDetail') return;
    const growing = f.friendVisits.at(-1) === '74' && f.time() < due;
    f.friendRanches.splice(0, f.friendRanches.length, { ranch_inst_id: '51',
      animals: growing ? [{ produce_ready_at_ms: String(due) }] : [],
      shelves: growing ? [] : [{ slot_index: 0, can_steal: true, lots: [lot] }] });
  };
  await f.service.getFriend('74');
  assert.equal((await f.service.automate('steal')).data.friendGid, '73');
  f.advance(1000);
  hint.observedAt = f.time();
  await f.service.getFriends();
  assert.equal(f.service.schedule().stealAt, due);
  await f.service.getFriend('73');
  assert.equal(f.service.schedule().stealAt, due, 'the same detailed shelf cannot re-arm a confirmed take');
  f.advance(9000);
  assert.equal((await f.service.automate('steal')).data.friendGid, '74');
  assert.equal(f.writes, 2);
  lot.remain_num = '5';
  await f.service.getFriend('73');
  assert.equal((await f.service.automate('steal')).data.friendGid, '73');
  assert.equal(f.writes, 3);
});

test('two unflagged friends retain independent production clocks and recheck each shelf after the farm steal delay', async () => {
  const f = fixture();
  f.realScene = true;
  f.delayMs = 2000;
  f.wallNow = () => f.time() - 35000;
  f.friendHosts.push('74');
  f.friendRoster.push(...f.friendHosts.map(gid => ({ gid })));
  await setOnlyAutomation(f, { friendSteal: true, intervalMinutes: 60 });
  const start = f.time();
  const deadlines = { 73: start + 48000, 74: start + 4600 };
  const shelf = slot_index => ({ slot_index, can_steal: true, lots: [{ item_id: '1060001', can_steal: true, remain_num: '2' }] });
  f.onRead = method => {
    if (method !== 'GetRanchDetail') return;
    const due = deadlines[f.friendVisits.at(-1)];
    f.friendRanches.splice(0, f.friendRanches.length, { ranch_inst_id: '51', animals: [{ produce_ready_at_ms: String(due) }],
      shelves: f.time() < due ? [] : f.time() < due + f.delayMs ? [shelf(0)] : [shelf(0), shelf(1)] });
  };
  assert.equal((await f.service.getFriend('74')).ok, true);
  assert.equal((await f.service.automate('steal')).data.skipped, true);
  assert.deepEqual(f.friendVisits, ['74', '73']);
  f.service = f.make();
  assert.deepEqual((await f.service.getAutomation()).data.friendMaturities.map(row => row.gid), ['74', '73']);
  assert.equal(f.service.schedule().stealAt, f.wallNow() + 4600);
  f.advance(4599);
  assert.equal((await f.service.automate('steal')).data.skipped, true);
  assert.equal(f.friendVisits.length, 2);
  f.advance(1);
  f.rosterError = Object.assign(new Error('名单额度已用完'), { isGovernedRejection: true });
  assert.equal((await f.service.automate('steal')).data.skipped, true);
  assert.equal(f.friendVisits.at(-1), '74');
  assert.equal(f.writes, 0);
  assert.equal(f.service.schedule().stealAt, f.wallNow() + f.delayMs);
  f.advance(f.delayMs - 1);
  assert.equal((await f.service.automate('steal')).data.skipped, true);
  f.advance(1);
  const result = await f.service.automate('steal');
  assert.equal(result.data.outcome, 'confirmed', result.error);
  assert.equal(result.data.friendGid, '74');
  assert.equal(result.data.requested, 1, 'the newly filled second shelf keeps its own delay');
  assert.equal(f.writes, 1);
  assert.equal(f.scene.snapshot().scene, 1);
});

test('a refilled shelf starts its own delay and a partial take by another friend keeps that deadline', async () => {
  const f = fixture();
  f.wallNow = f.time;
  f.delayMs = 10000;
  f.friendRoster.push({ gid: '73' });
  const lot = { item_id: '1060001', can_steal: true, remain_num: '4' };
  f.friendRanches.push({ ranch_inst_id: '51', shelves: [{ slot_index: 0, can_steal: true, lots: [lot] }] });
  await setOnlyAutomation(f, { friendSteal: true });
  await f.service.automate('steal');
  f.advance(3000);
  lot.remain_num = '5';
  await f.service.getFriend('73');
  const due = f.time() + f.delayMs;
  assert.equal(f.service.schedule().stealAt, due);
  f.advance(8000);
  lot.remain_num = '2';
  await f.service.getFriend('73');
  assert.equal(f.service.schedule().stealAt, due);
  assert.equal(f.writes, 0);
  f.advance(2000);
  assert.equal((await f.service.automate('steal')).data.outcome, 'confirmed');
  assert.equal(f.writes, 1);
});

test('empty shelves at predicted maturity consume the wakeup, and removed or blocked friends cannot be revisited', async () => {
  const f = fixture();
  f.wallNow = f.time;
  f.friendHosts.push('74');
  f.friendRoster.push({gid:'73'}, {gid:'74'});
  await setOnlyAutomation(f, {friendSteal:true, intervalMinutes:10});
  const at = f.time() + 4000;
  f.friendRanches.push({ranch_inst_id:'51', animals:[{ produce_ready_at_ms: String(at) }]});
  await f.service.automate('steal');
  await f.service.getFriend('74');
  f.blockedFriends.push('73');
  f.advance(4000);
  assert.equal((await f.service.automate('steal')).data.skipped, true);
  assert.deepEqual(f.friendVisits, ['73', '74', '74']);
  assert.equal(f.service.schedule().stealAt > f.wallNow(), true);
  assert.deepEqual((await f.service.getAutomation()).data.friendMaturities, []);
  assert.equal(f.writes, 0);
  f.friendRoster.length = 0;
  f.advance(600000);
  await f.service.automate('steal');
  assert.equal(f.friendVisits.length, 3);
});

test('own maturity advances the farm turn and farm priority preserves the deferred slot', async () => {
  const f = fixture();
  f.realScene = true;
  f.wallNow = f.time;
  const animal = f.facilities[0].ranch.animals[0];
  animal.can_harvest = animal.can_deliver = false;
  await setOnlyAutomation(f, {harvest:true, tasks:true, intervalMinutes:10});
  const at = f.time() + 5000;
  animal.mature_ready_at_ms = String(at);
  assert.ok((await f.service.automate()).data.skipped);
  assert.equal((await f.service.getAutomation()).data.nextAt, undefined);
  assert.equal(f.service.schedule().farmAt, at);
  const calls = f.calls.length;
  f.advance(4999);
  await f.service.automate('steal');
  assert.equal(f.calls.length, calls);
  f.advance(1);
  f.farmPriority = true;
  assert.equal((await f.service.automate()).code, 'RANCH_FARM_PRIORITY');
  assert.equal(f.service.schedule().farmAt, Infinity);
  f.farmPriority = false;
  animal.can_harvest = true;
  f.advance(32000);
  assert.equal((await f.service.automate()).data.action, 'harvest');
  assert.equal(f.writes, 1);
  assert.equal(f.scene.snapshot().scene, 1);
});

test('read-only lookup fills absent summaries locally and checks quiet hours and exclusions before visiting', async () => {
  const f = fixture();
  f.wallNow = f.time;
  f.friendRoster.push({ gid: '73' });
  assert.equal((await f.service.getFriends()).data.friends[0].ranchSummary, undefined);
  f.friendQuiet = true;
  assert.equal((await f.service.getFriend('73', true)).code, 'RANCH_FRIEND_QUIET');
  f.friendQuiet = false;
  f.blockedFriends.push('73');
  assert.equal((await f.service.getFriend('73', true)).code, 'RANCH_FRIEND_EXCLUDED');
  assert.deepEqual(f.friendVisits, []);
  f.blockedFriends.length = 0;
  f.friendRanches.push({ ranch_inst_id: '51', hazards: [{ hazard_id: '2', owner: '50', hazard_type: 1 }] });
  const lookup = await f.service.getFriend('73', true);
  assert.equal(lookup.data.cleanCount, 1);
  const summary = (await f.service.getFriends()).data.friends[0].ranchSummary;
  assert.deepEqual(summary, { canHelp: true, canSteal: false, observedAt: f.time() });
  assert.deepEqual(f.friendVisits, ['73']);
  assert.equal(f.writes, 0);
  f.reconnect();
  assert.equal((await f.service.getFriends()).data.friends[0].ranchSummary, undefined);
});

test('a detail read before the list cannot reset the help cursor and starve the next friend', async () => {
  const f = fixture();
  f.wallNow = f.time;
  f.friendHosts.push('74');
  f.friendRoster.push({ gid: '73' }, { gid: '74' });
  f.friendRanches.push({ ranch_inst_id: '51', hazards: [{ hazard_id: '2', owner: '50', hazard_type: 1 }] });
  await setOnlyAutomation(f, { friendClean: true });
  await f.service.getFriend('73');
  assert.equal((await f.service.automate('help')).data.friendGid, '73');
  f.advance(60 * 60000);
  assert.equal((await f.service.automate('help')).data.friendGid, '74');
  assert.deepEqual(f.friendVisits, ['73', '73', '74']);
});

test('a help-only ranch uses fresh farm roster evidence at help time even if the next roster request is unavailable', async () => {
  const f = fixture();
  f.wallNow = f.time;
  f.friendHosts.push('74');
  await setOnlyAutomation(f, { friendClean: true, friendSteal: false });
  f.service.observeRoster({ gids: [73, 74], at: f.time(), ranchSummaries: { 74: { canHelp: true, canSteal: false } } });
  f.rosterError = new Error('名单本轮无法重读');
  f.friendRanches.push({ ranch_inst_id: '51', hazards: [{ hazard_id: '2', owner: '50', hazard_type: 1 }] });
  await f.service.automate('steal');
  assert.deepEqual(f.friendVisits, []);
  const help = await f.service.automate('help');
  assert.equal(help.data?.action, 'cleanFriend', JSON.stringify(help));
  assert.deepEqual(f.friendVisits, ['74']);
  assert.equal(f.writes, 1);
});

test('删除后重建牧场服务只恢复其余好友的成熟提醒', async () => {
  const f = fixture();
  f.friendHosts.push('74');
  await setOnlyAutomation(f, { friendSteal: true });
  f.friendRanches.push({ ranch_inst_id: '51', animals: [{ produce_ready_at_ms: String(f.time() + 5000) }] });
  await f.service.getFriend('73');
  f.friendRanches[0].animals[0].produce_ready_at_ms = String(f.time() + 9000);
  await f.service.getFriend('74');
  const transitions = () => JSON.parse(fs.readFileSync(f.file)).friendPatrol.transitions.map(row => row.gid);
  assert.deepEqual(transitions(), ['73', '74']);
  f.service.removeFriend(73);
  assert.deepEqual(transitions(), ['74']);
  f.service = f.make();
  f.advance(5500);
  f.rosterError = new Error('无新名单');
  await f.service.automate('steal');
  assert.deepEqual(f.friendVisits, ['73', '74']);
});

test('删除回执会移除已核对的牧场提示，普通名单缺项仍保留提示', async () => {
  const f = fixture();
  f.friendHosts.push('74');
  f.friendRoster.push({ gid: '73' }, { gid: '74' });
  await setOnlyAutomation(f, { friendSteal: true, friendClean: true, intervalMinutes: 60 });
  await f.service.getFriends();
  const roster = { gids: [73, 74], at: Date.now(), ranchSummaries: { 74: { canSteal: true, canHelp: true } } };
  f.service.observeRoster(roster);
  f.service.observeRoster({ gids: [73], at: roster.at });
  assert.ok(Number.isFinite(f.service.schedule().knownStealAt));
  f.service.removeFriend(74);
  assert.equal(f.service.schedule().knownStealAt, Infinity);
  f.rosterError = new Error('本轮没有新名单');
  await f.service.automate('help');
  assert.deepEqual(f.friendVisits, []);
  assert.equal(f.writes, 0);
});

test('count-only farm roster evidence wakes a ranch steal before a long patrol, with cleanup reserved for the help turn', async () => {
  const f = fixture();
  f.friendHosts.push('74');
  f.friendRoster.push({gid:'73'}, {gid:'74'});
  await setOnlyAutomation(f, {friendSteal:true,friendClean:true,intervalMinutes:60});
  await f.service.automate('steal');
  const { recordRosterReply } = require('../src/services/friend-api');
  const roster = recordRosterReply([{gid:73}, {gid:74, big_farm_status:{steal_lot_count:1,help_count:2}}]);
  const hint = roster.ranchSummaries[74];
  assert.deepEqual(hint, {canSteal:true,canHelp:true,stealLots:1});
  f.service.observeRoster(roster);
  assert.ok(Number.isFinite(f.service.schedule().knownStealAt));
  f.service.observeRoster({gids:[73],ranchSummaries:{},at:roster.at});
  assert.ok(Number.isFinite(f.service.schedule().knownStealAt));
  f.advance(1000);
  f.friendRanches.push({ ranch_inst_id:'51', hazards:[{hazard_id:'2', owner:'50', hazard_type:1}],
    shelves:[{slot_index:0,can_steal:true,lots:[{item_id:'1060001',can_steal:true,remain_num:'2'}]}] });
  const steal = await f.service.automate('steal');
  assert.equal(steal.data.action, 'stealFriend');
  assert.equal(steal.data.friendGid, '74');
  assert.equal(f.calls.includes('CleanAllRanch'), false);
  f.friendRanches[0].shelves = [];
  f.advance(1500);
  assert.equal((await f.service.automate('help')).data.action, 'cleanFriend');
  assert.equal(f.writes, 2);
});

test('牧场名单限额只推迟补查，已知好友仍按全局成熟倒计时核对货架', async () => {
  const f = fixture();
  f.wallNow = f.time;
  f.friendHosts.push('74');
  f.friendRoster.push({ gid: '73' }, { gid: '74' });
  await setOnlyAutomation(f, { friendSteal: true });
  const due = f.time() + 4000;
  f.friendRanches.push({ ranch_inst_id: '51', animals: [{ produce_ready_at_ms: String(due) }] });
  assert.ok((await f.service.getFriend('73')).ok);
  f.rosterError = Object.assign(new Error('名单额度已用完'), {
    governedReason: 'budget_method', isGovernedRejection: true, governedRetryAt: f.time() + 60001,
  });
  assert.ok((await f.service.automate('steal')).data.skipped);
  assert.equal(f.service.schedule().stealAt, due);
  assert.deepEqual(f.friendVisits, ['73']);
  f.advance(4000);
  await f.service.automate('steal');
  assert.deepEqual(f.friendVisits, ['73', '73']);
  assert.ok(f.service.schedule().stealAt > f.time(), 'the consumed deadline cannot spin while the roster is held');
});

test('农场优先退让后按短重试检查礼包，不会将尚未读取的商城推迟一轮', async () => {
  const f = fixture(false, MALL_GIFT_CUTOVER);
  f.realScene = true; f.wallNow = f.time; f.mallGoods = [fiveCanGift()];
  await setOnlyAutomation(f, { mallGift: true, harvest: true });
  f.farmPriority = true;
  assert.equal((await f.service.automate()).code, 'RANCH_FARM_PRIORITY');
  assert.equal(f.writes, 0);
  assert.equal(f.service.schedule().farmAt, f.time());
  f.farmPriority = false;
  f.advance(4000);
  const claimed = (await f.service.automate()).data;
  assert.equal(claimed.action, 'claimMallGift');
  assert.equal((await f.make().getOperation(claimed.id)).data.outcome, 'confirmed');
  assert.equal(f.writes, 1);
});

test('旧礼包丢回执时保留单独核验记录，商城离线也不阻塞收获，后续限购可结案', async () => {
  const f = fixture(false, MALL_GIFT_CUTOVER);
  f.wallNow = f.time; f.mallGoods = [fiveCanGift()];
  await setOnlyAutomation(f, { mallGift: true, harvest: true });
  f.timeout();
  const { data: gift } = await f.service.automate();
  assert.equal(gift.outcome, 'unknown');
  const saved = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  delete saved.mallGiftAttempt.review;
  fs.writeFileSync(f.file, JSON.stringify(saved));
  f.timeout(false);
  f.advance(31000);
  f.onRead = name => { if (name === 'GetMallListBySlotType') throw new Error('fixture offline'); };
  const svc = f.make();
  assert.equal((await svc.automate()).ok, false);
  const next = (await svc.automate()).data;
  assert.equal(next.action, 'harvest');
  assert.equal(next.outcome, 'confirmed');
  assert.equal(f.writes, 2);
  f.onRead = undefined;
  f.mallGoods[0].purchase_limit.bought_count = '1';
  f.advance(31000);
  const restart = f.make();
  await restart.automate();
  const result = (await restart.getOperation(gift.id)).data;
  assert.equal(result.outcome, 'acknowledged');
  assert.deepEqual(result.rewards, []);
  assert.equal((await restart.getState('animals')).data.lastOperation.id, next.id);
  assert.equal((await restart.execute(gift.id)).data.replayed, true);
  assert.equal(f.writes, 2);
});

test('unknown manual purchase gets a read-only deadline and later protects its item without stopping husbandry', async () => {
  const f = fixture();
  f.wallNow = f.time;
  const id = await quoteBuy(f);
  f.timeout();
  assert.equal((await f.service.execute(id)).data.outcome, 'unknown');
  assert.equal(f.service.schedule().farmAt, f.time() + 30000);
  f.advance(30000);
  f.timeout(false);
  const restored = f.make();
  assert.equal((await restored.automate()).data.skipped, true);
  assert.equal((await restored.getOperation(id)).data.outcome, 'replanned');
  assert.equal((await restored.prepare('produce', { all: true })).ok, true);
  const original = JSON.parse(fs.readFileSync(f.file)).quotes.find(row => row.id === id);
  assert.equal((await restored.prepare('buy', original.input)).code, 'RANCH_TARGET_HELD');
  assert.equal(f.writes, 1);
  f.cubs.set(original.plan.expectedRewards[0].id, Number(original.plan.expectedRewards[0].count));
  await restored.getState();
  assert.equal((await restored.prepare('buy', original.input)).ok, true);
});

test('a prolonged quiet period defers the original cleanup without visiting or blocking the farm', async () => {
  const f = fixture();
  f.wallNow = f.time;
  const id = await unknownClean(f);
  f.friendQuiet = true;
  const visits = f.friendVisits.length;
  f.advance(30000);
  await f.service.automate();
  assert.equal(f.service.schedule().farmAt, f.time() + 300000);
  f.advance(300000);
  const restored = f.make();
  await restored.automate();
  assert.equal(f.friendVisits.length, visits);
  assert.equal((await restored.getCleanOperation(id)).data.cleanReview, 'deferred');
  assert.equal((await restored.prepare('produce', { all: true })).ok, true);
});

test('verified egg sales with stale task counters do not stall production or sell the same task gap twice', async () => {
  const f = fixture();
  f.wallNow = f.time;
  const task = { id: '300006', desc: '出售鸡蛋', progress: '1', total_progress: '3', task_type: 4, is_unlocked: true };
  f.tasks.push(task);
  f.products.push(ranchProduct('9007199254741001', '15', '1'));
  const policy = (await f.service.getAutomation()).data.policy;
  await f.service.setAutomation({ ...policy, enabled: true, eggSale: true });
  f.advance(31000);
  const { data } = await f.service.automate();
  assert.equal(data.taskSaleReceipt, true);
  assert.equal(f.service.schedule().farmAt, f.time() + 30000);
  for (let i = 0; i < 4; i++) {
    f.advance(30000);
    await f.service.automate();
  }
  assert.equal((await f.service.getOperation(data.id)).data.outcome, 'replanned');
  assert.equal((await f.service.prepare('produce', { all: true })).ok, true);
  const original = JSON.parse(fs.readFileSync(f.file)).quotes.find(row => row.id === data.id);
  assert.equal((await f.service.prepare('sell', original.input)).code, 'RANCH_TARGET_HELD');
  assert.equal(f.calls.filter(method => method === 'Sell').length, 1);
  task.progress = '3';
  await f.service.getState('tasks');
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(f.file)).autoOperationHolds).length, 0);
});

test('confirmed vacancies trigger both stock turns even when sales or other chores keep resetting the patrol cursor', async () => {
  const f = fixture();
  f.wallNow = f.time;
  f.facilities[0] = stockRoom('11', 1, 5);
  f.facilities.push(stockRoom('12', 2, 3));
  f.goods = () => [chick, sheep];
  await startStock(f, { harvest: true, clean: true, tasks: true, sellProducts: true, stockShed: true });
  assert.equal(f.service.schedule().farmAt, f.time() + 30_000);
  assert.equal((await f.service.getState()).ok, true);
  assert.equal(f.writes, 0);
  const cursor = (await f.service.getAutomation()).data.cursor;
  const actions = [];
  let revision = 0;
  for (let i = 0; i < 4; i++) {
    const due = f.service.schedule().farmAt;
    assert.equal(due, f.time() + 15_000);
    f.advance(5000);
    await f.service.getState();
    assert.equal(f.service.schedule().farmAt, due, 'panel refresh neither postpones nor accelerates the turn');
    assert.equal(f.service.stateRevision(), revision, 'reading the panel must not invalidate the cache');
    f.advance(10000);
    const turn = await f.service.automate();
    assert.equal(turn.data.outcome, 'confirmed');
    actions.push(turn.data.action);
    assert.ok(f.service.stateRevision() > revision);
    revision = f.service.stateRevision();
  }
  assert.equal((await f.service.getState()).data.automaticRevision, revision);
  assert.deepEqual(actions.sort(), ['buy', 'buy', 'place', 'place']);
  assert.equal((await f.service.getAutomation()).data.cursor, cursor, 'the regular turn is preserved');
  assert.deepEqual([f.facilities[0].ranch.animal_count, f.facilities[2].ranch.animal_count], [5, 3]);
  assert.equal(f.service.schedule().farmAt, Infinity);
  assert.equal(f.writes, 4);
});

test('a missing listing cannot cause an endless timed shop scan and fresh cubs still wake the worker', async () => {
  const f = fixture();
  f.wallNow = f.time;
  f.goods = () => [sheep];
  await startStock(f, { clean: true });
  await f.service.getState();
  f.advance(15000);
  assert.equal((await f.service.automate()).data.skipped, true);
  assert.equal(f.calls.filter(name => name === 'ShopInfo').length, 1);
  await f.service.getState();
  assert.equal(f.service.schedule().farmAt, Infinity);
  f.cubs.set('60001', 3);
  await f.service.getState();
  assert.equal(f.service.schedule().farmAt, f.time() + 15000);
  f.advance(15000);
  assert.equal((await f.service.automate()).data.action, 'place');
  assert.equal(f.service.schedule().farmAt, Infinity);
  assert.equal(f.writes, 1);
});

test('queued husbandry rechecks manual holds, player identity, disabled budgets and occupancy before purchase', async () => {
  const f = fixture();
  f.wallNow = f.time;
  await startStock(f, { clean: true });
  await f.service.getState();
  const manual = await quoteBuy(f);
  const before = f.calls.length;
  assert.equal(f.service.schedule().farmAt, f.time() + 60_000);
  assert.equal((await f.service.cancel(manual)).data.cancelled, true);
  assert.equal(f.service.schedule().farmAt, f.time() + 15000);
  f.reconnect();
  assert.equal(f.service.schedule().farmAt, f.time() + 30000);
  await f.service.getState();
  f.advance(15000);
  f.facilities[0].ranch.capacity = 1;
  f.facilities[0].capacity = 1;
  assert.equal((await f.service.automate()).data.skipped, true);
  assert.equal(f.service.schedule().farmAt, Infinity);
  assert.equal(f.calls.slice(before).includes('ShopInfo'), false);
  f.facilities[0] = stockRoom('11', 1, 3);
  await f.service.getState();
  assert.ok(Number.isFinite(f.service.schedule().farmAt));
  await f.service.setAutomation({ ...stockPolicy, buyMissingCubs: false });
  await f.service.getState();
  assert.equal(f.service.schedule().farmAt, Infinity);
  assert.equal(f.writes, 0);
});

test('an active coop or shed keeps its current stalls when the upgrade timer is absent, running or awaiting confirmation', async () => {
  for (const type of [1, 2]) {
    for (const [stage, end] of [[1, '0'], [1, '1800000600'], [2, '0'], [2, '-1']]) {
      const f = fixture();
      f.facilities[0] = { ...stockRoom('11', type, 2), upgrade_state: stage, upgrade_end_time: end };
      f.goods = () => [chick, sheep];
      await startStock(f, { stockCoop: type === 1, stockShed: type === 2 });
      const observed = await f.service.getState();
      assert.equal(observed.data.facilities[0].upgrade.canComplete, false);
      const buy = await stockRound(f);
      assert.equal(buy.action, 'buy');
      assert.equal(buy.completed, 2);
      const placed = await stockRound(f);
      assert.equal(placed.action, 'place');
      assert.equal(placed.completed, 2);
      assert.equal((await stockRound(f)).skipped, true);
      assert.equal(f.facilities[0].ranch.animal_count, 2);
      assert.equal(f.writes, 2, 'neither starts nor completes an upgrade');
    }
  }
});

test('a disabled room with apparent vacancies is not mistaken for a running upgrade', async () => {
  for (const state of [2, 3]) {
    const f = fixture();
    f.facilities[0] = { ...stockRoom('11', 1, 2), state, upgrade_state: 2 };
    f.cubs.set('60001', 2);
    await startStock(f);
    assert.equal((await stockRound(f)).skipped, true);
    assert.equal(JSON.parse(fs.readFileSync(f.file)).automationStatuses.stockCoop, 'facility_inactive');
    assert.equal(f.service.schedule().farmAt, Infinity);
    assert.equal(f.writes, 0);
  }
});

for (const fromBag of [true, false]) {
  test(`a missing upgrade receipt preserves existing stalls for ${fromBag ? 'owned animals' : 'opted-in restocking'}`, async () => {
    const f = fixture(true);
    f.wallNow = f.time;
    await startStock(f, { buyMissingCubs: !fromBag });
    if (fromBag) f.cubs.set('60001', 5);
    const pending = await f.service.prepare('upgrade', { facilityId: '11' });
    assert.equal(pending.ok, true);
    f.mutateReply = reply => ({ ...reply, upgrade: { ...reply.upgrade, target_level: 9 } });
    const missing = await f.service.execute(pending.data.id);
    assert.equal(missing.data.outcome, 'unknown');
    f.mutateReply = null;
    Object.assign(f.facilities[0], { upgrade_state: 2, upgrade_end_time: '0' });

    const { createRanchScheduler } = require('../src/services/ranch-scheduler');
    let delta;
    let turn;
    const scheduler = createRanchScheduler({
      read: () => f.service.schedule(), now: f.time, ready: () => true, pauseMs: () => 0,
      farmStrikeDue: () => false, retryMs: () => 5000,
      arm: d => { delta = d; }, cancel: () => { delta = undefined; },
      run: async lane => { turn = await f.service.automate(lane); return turn; },
      onError: error => { throw error; },
    });
    scheduler.start();
    try {
      assert.equal(delta, 30000);
      f.advance(delta);
      await scheduler.tick();
      assert.equal(f.writes, 1);
      assert.equal((await f.service.execute(pending.data.id)).data.outcome, 'replanned');
      for (const expected of (fromBag ? ['place'] : ['buy', 'place'])) {
        assert.ok(Number.isFinite(delta) && delta > 0 && delta <= 15000);
        f.advance(delta);
        await scheduler.tick();
        assert.equal(turn.data.action, expected);
        assert.equal(turn.data.outcome, 'confirmed');
        assert.equal(turn.data.completed, 2);
      }
      assert.equal(f.facilities[0].ranch.animal_count, 3);
      assert.equal(f.facilities[0].upgrade_state, 2);
      assert.equal(f.calls.filter(call => call === 'UpgradeBuilding').length, 1);
      assert.equal(f.calls.includes('CompleteBuildingUpgrade'), false);
      assert.equal(f.writes, fromBag ? 2 : 3);
    } finally {
      scheduler.stop();
    }
  });
}

test('牧场自动名单逐页复核免打扰、停止和设置版本，恢复只读尚未发出的页', async () => {
  const proto = require('../src/utils/proto');
  const { createRanchFriendRoster } = require('../src/services/ranch-friend-roster');
  await proto.loadProto();
  const { types } = proto;
  for (const reason of ['quiet', 'stop', 'settings', 'sync']) {
    let now = 1800000000000;
    let quiet = false;
    let running = true;
    const calls = [];
    const pages = [];
    const ws = {};
    const file = fixturePath(`roster-${reason}.json`);
    const ids = Array.from({ length: 85 }, (_, i) => String(1201 + i));
    const network = {
      getWs: () => ws, isConnected: () => true, getUserState: () => ({ gid: 43 }),
      withRanchScene: callback => callback({ assertCurrent() {} }),
      async sendMsgAsync(_, method, body) {
        calls.push(method);
        let rows;
        if (method === 'GetAll') {
          if (reason === 'quiet' || reason === 'sync') quiet = true;
          rows = reason === 'sync' ? [] : ids.map(gid => ({ gid }));
        } else if (method === 'SyncAll') {
          rows = ids.map(gid => ({ gid, big_farm_status: {} }));
        } else {
          assert.equal(method, 'GetGameFriends');
          const page = types.GetGameFriendsRequest.decode(body).gids.map(String);
          pages.push(...page);
          if (calls.length === 2 && reason === 'stop') running = false;
          if (calls.length === 2 && reason === 'settings') await service.setAutomation({ ...policy, enabled: false });
          rows = page.map(gid => ({ gid, big_farm_status: {} }));
        }
        const reply = method === 'SyncAll' ? types.SyncAllFriendsReply : types.GetAllFriendsReply;
        return { body: reply.encode(reply.fromObject({ game_friends: rows })).finish() };
      },
    };
    const read = createRanchFriendRoster({ network, types, origin: () => 'session', platform: () => 'qq',
      knownFriends: () => [], now: () => now });
    const service = createRanchService({ network, file: () => file, now: () => now, wallNow: () => now,
      canAutomate: () => running, canVisitFriend: () => !quiet, getFriendTargets: read });
    const policy = { ...(await service.getAutomation()).data.policy, enabled: true, friendSteal: true };
    assert.equal((await service.setAutomation(policy)).ok, true);
    assert.equal((await service.automate('steal')).code, 'RANCH_AUTOMATION_PAUSED', reason);
    assert.deepEqual(calls, quiet ? ['GetAll'] : ['GetAll', 'GetGameFriends']);
    quiet = false;
    running = true;
    if (reason === 'settings') assert.equal((await service.setAutomation(policy)).ok, true);
    now += 5000;
    assert.equal((await service.automate('steal')).data?.skipped, true);
    assert.deepEqual(calls, reason === 'sync' ? ['GetAll', 'SyncAll']
      : ['GetAll', 'GetGameFriends', 'GetGameFriends', 'GetGameFriends']);
    assert.deepEqual(pages, reason === 'sync' ? [] : ids);
  }
});

test('已加入的手动刷新可在停用自动化后共用断点，静默、停机、换连接和请求失败不接续', async t => {
  const proto = require('../src/utils/proto');
  await proto.loadProto();
  const friends = require('../src/services/friend-api');
  t.mock.method(friends, 'getRosterSnapshot', () => null);
  t.mock.method(friends, 'getEffectiveKnownQqFriendGids', () => []);
  const { types } = proto;
  const ids = Array.from({ length: 85 }, (_, i) => String(1201 + i));
  for (const reason of ['settings', 'quiet', 'stop', 'reconnect', 'failure', 'recovery', 'quota', 'laterQuiet']) {
    const file = fixturePath(`joined-${reason}.json`);
    const calls = [];
    const pages = [];
    let ws = {};
    let running = true;
    let quiet = false;
    let panels;
    const network = {
      getWs: () => ws, isConnected: () => true, getUserState: () => ({ gid: 43 }),
      async withRanchScene(callback) {
        try { return await callback({ assertCurrent() {} }); }
        catch (failure) {
          if (reason === 'recovery') failure.sceneRecoveryRequired = true;
          throw failure;
        }
      },
      async sendMsgAsync(_, method, body) {
        calls.push(method);
        const page = method === 'GetAll' ? null : types.GetGameFriendsRequest.decode(body).gids.map(String);
        if (page) pages.push(...page);
        if (calls.length === 2) {
          panels = [service.getFriends(), service.getFriends()];
          if (reason === 'failure') throw new Error('名单读取失败');
          if (reason === 'quota') throw Object.assign(new Error('名单额度不足'), { isGovernedRejection: true, governedReason: 'budget_method' });
          if (reason === 'quiet') quiet = true;
          else if (reason === 'stop') running = false;
          else if (reason === 'reconnect') ws = {};
          else await service.setAutomation({ ...policy, enabled: false });
        }
        if (calls.length === 3 && reason === 'laterQuiet') quiet = true;
        const rows = (page || ids).map(gid => ({ gid, ...(page && { big_farm_status: {} }) }));
        return { body: types.GetAllFriendsReply.encode(types.GetAllFriendsReply.fromObject({ game_friends: rows })).finish() };
      },
    };
    const service = createRanchService({ network, file: () => file, canAutomate: () => running, canVisitFriend: () => !quiet });
    const policy = { ...(await service.getAutomation()).data.policy, enabled: true, friendSteal: true };
    assert.ok((await service.setAutomation(policy)).ok);
    const auto = await service.automate('steal');
    const expected = { failure: 'RANCH_READ_FAILED', quota: 'RANCH_READ_FAILED', reconnect: 'RANCH_SESSION_CHANGED' }[reason] || 'RANCH_AUTOMATION_PAUSED';
    if (reason === 'quota') assert.ok(auto.data?.skipped);
    else assert.equal(auto.code, expected, reason);
    assert.equal(panels?.length, 2);
    for (const panel of await Promise.all(panels)) {
      if (reason === 'settings') {
        assert.ok(panel.ok, panel.error);
        assert.equal(panel.data.partial, undefined);
        assert.deepEqual(panel.data.friends.map(row => row.gid), ids);
      } else assert.equal(panel.code, expected, reason);
    }
    const batches = reason === 'settings' ? 3 : reason === 'laterQuiet' ? 2 : 1;
    assert.deepEqual(calls, ['GetAll', ...Array.from({ length: batches }, () => 'GetGameFriends')]);
    assert.deepEqual(pages, ids.slice(0, batches * 35));
  }
});

test('补页到期碰到名单方法额度时新提示按下一次调度处理，总额度和场景恢复仍退避', async () => {
  const { createRanchScheduler } = require('../src/services/ranch-scheduler');
  for (const reason of ['roster', 'total', 'recovery', 'empty']) {
    const f = fixture();
    f.wallNow = f.time;
    let pageAt;
    let delay;
    let attempts = 0;
    const read = () => {
      attempts++;
      pageAt = f.time() + 60001;
      f.service.observeRoster({ gids: [73], at: f.time(), ranchSummaries: { 73: { canSteal: reason !== 'empty' } } });
      throw Object.assign(new Error('名单暂缓'), {
        governedReason: reason === 'total' ? 'budget_total' : 'budget_method', isGovernedRejection: true,
        governedRetryAt: pageAt, sceneRecoveryRequired: reason === 'recovery',
      });
    };
    read.nextPageAt = () => pageAt;
    f.service = f.make(read);
    await setOnlyAutomation(f, { friendSteal: true });
    pageAt = f.time();
    const scheduler = createRanchScheduler({
      now: f.time, ready: () => true, read: () => f.service.schedule(), run: lane => f.service.automate(lane),
      pauseMs: () => 0, farmStrikeDue: () => false, retryMs: () => 3000, arm: ms => { delay = ms; }, cancel() {},
    });
    scheduler.start();
    await scheduler.tick();
    assert.equal(attempts, 1);
    assert.deepEqual(f.friendVisits, []);
    if (reason === 'roster') {
      assert.equal(delay, 1);
      f.advance(delay);
      await scheduler.tick();
      assert.deepEqual(f.friendVisits, ['73']);
      assert.equal(attempts, 1);
      assert.ok(delay > 1);
    } else assert.ok(delay >= 3000, reason);
    assert.equal(f.writes, 0);
    scheduler.stop();
  }
});

test('500 人的全局牧场摘要只访问有货目标，读回货架后再采摘，清理不空跑', async () => {
  const f = fixture();
  f.wallNow = f.time;
  f.realScene = true;
  f.friendRoster = Array.from({ length: 500 }, (_, i) => ({ gid: String(10001 + i) }));
  f.friendHosts.push('10499', '10500');
  await setOnlyAutomation(f, { friendSteal: true, friendClean: true });
  for (const row of f.friendRoster) row.ranchSummary = { canSteal: Number(row.gid) >= 10499, canHelp: false, observedAt: f.time() };
  await f.service.getFriends();
  f.rosterError = new Error('不应重新读取已有全局摘要');
  f.friendRanches.push({ ranch_inst_id: '51', shelves: [
    { slot_index: 0, can_steal: true, lots: [{ item_id: '1060001', can_steal: true, remain_num: '2' }] },
  ] });
  const first = await f.service.automate('steal');
  assert.equal(first.data?.friendGid, '10499', first.error);
  assert.equal(first.data.anotherFriendDue, true);
  f.friendRanches[0].shelves = [];
  assert.equal((await f.service.automate('steal')).data?.skipped, true);
  assert.deepEqual(f.friendVisits, ['10499', '10500']);
  f.rosterError = null;
  assert.equal((await f.service.automate('help')).data?.skipped, true);
  assert.equal((await f.service.automate('steal')).data?.skipped, true);
  assert.deepEqual(f.friendVisits, ['10499', '10500']);
  assert.equal(f.calls.filter(name => name === 'GetRanchDetail').length, 2);
  assert.equal(f.calls.filter(name => name === 'StealProduce').length, 1);
  assert.equal(f.writes, 1);
});

test('明确空货不逐人进门，缺失摘要只在名单补齐后抽查，过期摘要不阻止重查', async () => {
  const f = fixture();
  f.wallNow = f.time;
  await setOnlyAutomation(f, { friendSteal: true, friendClean: true });
  const row = { gid: '73', ranchSummary: { canSteal: false, canHelp: false, observedAt: f.time() } };
  f.friendRoster = [row];
  await f.service.automate('steal');
  await f.service.automate('help');
  assert.deepEqual(f.friendVisits, []);
  f.friendRoster = { friends: [{ gid: '73' }, { gid: '74' }], partial: true };
  f.friendHosts.push('74');
  f.advance(91000);
  await f.service.automate('steal');
  await f.service.automate('help');
  assert.deepEqual(f.friendVisits, []);
  f.friendRoster = [row, { gid: '74' }];
  await f.service.automate('steal');
  assert.deepEqual(f.friendVisits, ['73']);
  assert.equal(f.writes, 0);
});

test('名单额度用完后仍能处理新收到的采摘摘要，删除、黑名单与换连接立即生效', async () => {
  const f = fixture();
  f.wallNow = f.time;
  f.friendHosts.push('74', '75', '76');
  await setOnlyAutomation(f, { friendSteal: true });
  f.rosterError = Object.assign(new Error('名单暂缓'), {
    governedReason: 'budget_method', isGovernedRejection: true, governedRetryAt: f.time() + 60001,
  });
  await f.service.automate('steal');
  const gids = [73, 74, 75, 76];
  f.service.observeRoster({ gids, at: f.time(), ranchSummaries: Object.fromEntries(gids.map(gid => [gid, { canSteal: true }])) });
  f.service.removeFriend('73');
  f.blockedFriends.push('74');
  assert.equal(f.service.schedule().stealAt, f.time());
  await f.service.automate('steal');
  assert.deepEqual(f.friendVisits, ['75']);
  f.reconnect();
  await f.service.automate('steal');
  assert.deepEqual(f.friendVisits, ['75']);
  assert.equal(f.writes, 0);
});

test('全局目标在切场景、进门或货架读取时失效，立即停止后续请求并归还原场景', async () => {
  for (const [stage, response] of [['PlayerSceneLogin', 'remove'], ['EnterHomestead', 'block'], ['GetRanchDetail', 'remove']]) {
    const f = fixture();
    f.realScene = true;
    f.wallNow = f.time;
    await setOnlyAutomation(f, { friendSteal: true });
    f.friendRoster.push({ gid: '73', ranchSummary: { canSteal: true, observedAt: f.time() } });
    await f.service.getFriends();
    f.friendRanches.push({ ranch_inst_id: '51', shelves: [
      { slot_index: 0, can_steal: true, lots: [{ item_id: '1060001', can_steal: true, remain_num: '2' }] },
    ] });
    f.onRead = method => {
      if (method !== stage) return;
      f.onRead = undefined;
      if (response === 'remove') f.service.removeFriend('73');
      else f.blockedFriends.push('73');
    };
    const result = await f.service.automate('steal');
    assert.equal(result.code, 'RANCH_AUTOMATION_PAUSED', stage);
    if (stage === 'PlayerSceneLogin') assert.deepEqual(f.friendVisits, []);
    if (stage !== 'GetRanchDetail') assert.ok(!f.calls.includes('GetRanchDetail'));
    assert.equal(f.writes, 0);
    assert.equal(f.scene.snapshot().scene, 1);
    if (response === 'remove') assert.equal(f.service.schedule().knownStealAt, Infinity);
  }
});

test('读取失败显示首错类别，服务拒绝优先于本地标志且不暴露原文', async () => {
  for (const [flags, category, label] of [
    [{ isServerBusinessError: true, serverErrorCode: 104, isGovernedRejection: true }, 'business', '服务端拒绝'],
    [{ code: 'LOCAL_REQUEST_TIMEOUT' }, 'timeout', '请求超时'],
    [{ code: 'SESSION_CONNECTION_CHANGED' }, 'connection', '连接发生变化'],
    [{ isGovernedRejection: true }, 'budget', '请求额度不足'],
    [{ code: 'LOCAL_BUSINESS_PAUSED' }, 'paused', '重点防护'],
    [{ code: 'UNRECOGNIZED' }, 'unknown', '地块失败'],
  ]) {
    const f = fixture();
    f.onRead = method => {
      if (method === 'AllCells') throw Object.assign(new Error('secret upstream detail'), flags);
    };
    const result = await f.service.getState();
    assert.equal(result.ok, false);
    assert.equal(result.failureStage, 'cells');
    assert.equal(result.failureKind, 'request');
    assert.equal(result.failureCategory, category);
    assert.equal(result.error.includes(label), true, result.error);
    assert.doesNotMatch(JSON.stringify(result), /secret upstream detail/);
    assert.equal(f.writes, 0);
  }
});

test('保存失败清理临时文件且保留可继续使用的原有操作记录', async (t) => {
  const f = fixture();
  const quote = await quoteBuy(f);
  const before = fs.readFileSync(f.file);
  const fsync = fs.fsyncSync;
  const mocked = t.mock.method(fs, 'fsyncSync', () => { throw Object.assign(new Error('synthetic'), { code: 'ENOSPC' }); });
  const result = await f.service.cancel(quote);
  mocked.mock.restore();
  assert.equal(fs.fsyncSync, fsync);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'RANCH_STORAGE_ERROR');
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.deepEqual(fs.readdirSync(root).filter(name => name.startsWith(`${path.basename(f.file)  }.`)), []);
  assert.equal((await f.service.cancel(quote)).ok, true);
  assert.equal(f.writes, 0);
});

async function mosquitoFixture(extra = {}) {
  const f = fixture();
  f.friendRoster.push({ gid: '72' }, { gid: '73' });
  f.friendFacility = { facility_id: 6001003, module_type: 6, state: 1 };
  f.friendRanches.push({ ranch_inst_id: '51', husbandry_type: 1, hazards: [] });
  f.opTimes = [{ op_id: '11003', times_limit: '3', used_times: '1', remaining_times: '2' }];
  await setOnlyAutomation(f, { friendMosquito: true, mosquitoTarget: '73', mosquitoDailyLimit: 1, ...extra });
  return f;
}

test('ranch mischief requires an explicit target and uses the existing help opportunity', async () => {
  const blank = fixture();
  assert.equal((await blank.service.getAutomation()).data.policy.friendMosquito, false);
  for (const bad of [{}, ...[-1, 1.2, '', '0', null, true, Number.MAX_SAFE_INTEGER + 1].map(mosquitoDailyLimit => ({ mosquitoTarget: '73', mosquitoDailyLimit })),
    { mosquitoTarget: '0', mosquitoDailyLimit: 1 }]) {
    assert.equal((await blank.service.setAutomation({ enabled: true, friendMosquito: true, ...bad })).ok, false);
  }
  const f = await mosquitoFixture();
  assert.equal(f.service.schedule().help, true);
  f.friendQuiet = true;
  await f.service.automate('help');
  f.friendQuiet = false;
  f.blockedFriends.push('73');
  await f.service.automate('help');
  assert.deepEqual(f.friendVisits, []);
  f.blockedFriends.length = 0;
  f.realScene = true;
  const result = await f.service.automate('help');
  assert.equal(result.data?.outcome, 'confirmed', JSON.stringify(result));
  assert.deepEqual(f.friendVisits, ['73']);
  assert.equal(f.calls.filter(x => x === 'GetRanchDetail').length, 2);
  assert.equal(f.scene.snapshot().scene, 1);
  await f.make().automate('help');
  assert.equal(f.writes, 1);
  f.advance(86400000);
  f.friendRanches[0].hazards = [];
  await f.make().automate('help');
  assert.equal(f.writes, 2);
});

test('mosquito automation stops on revocation, unavailable quota and unknown receipt without blocking own harvest', async () => {
  for (const reason of ['quiet', 'quota', 'missing', 'disabled']) {
    const f = await mosquitoFixture();
    if (reason === 'missing') f.friendRoster.pop();
    if (reason === 'quota') f.opTimes[0].remaining_times = '0';
    if (reason === 'disabled') await setOnlyAutomation(f, { friendMosquito: false });
    if (reason === 'quiet') f.onRead = method => { if (method === 'GetRanchOpTimes') f.friendQuiet = true; };
    await f.service.automate('help');
    assert.equal(f.writes, 0, reason);
  }
  const f = await mosquitoFixture({ harvest: true, mosquitoDailyLimit: 2 });
  f.timeout();
  assert.equal((await f.service.automate('help')).data?.outcome, 'unknown');
  f.timeout(false);
  const restored = f.make();
  f.advance(600000);
  await restored.automate('help');
  assert.equal(f.writes, 1);
  assert.equal((await restored.automate('farm')).data?.action, 'harvest');
});

test('mosquito quota is refunded only before send and a later matching observation can release a durable hold', async () => {
  const f = await mosquitoFixture();
  f.rejectUnsent = true;
  assert.equal((await f.service.automate('help')).data?.outcome, 'not_sent');
  assert.equal((await f.service.getAutomation()).data.mosquitoPending, false);
  f.rejectUnsent = false;
  f.timeout();
  assert.equal((await f.make().automate('help')).data?.outcome, 'unknown');
  f.timeout(false);
  const restored = f.make();
  const hazard = { hazard_id: '37', owner: '43', hazard_type: 1 };
  f.friendRanches[0].hazards.push(hazard);
  assert.equal((await restored.getFriend('73')).ok, true);
  assert.equal((await restored.getAutomation()).data.mosquitoPending, true);
  hazard.owner = '42';
  assert.equal((await restored.getFriend('73')).ok, true);
  const { data } = await restored.getAutomation();
  assert.equal(data.mosquitoPending, false);
  assert.equal(data.usage.mosquito, '1');
  await restored.automate('help');
  assert.equal(f.writes, 1);
});

test('mosquito attempts yield the next help opportunity to cleaning even after cooldown', async () => {
  const f = await mosquitoFixture({ friendClean: true, mosquitoDailyLimit: 2 });
  f.friendRoster[1] = flaggedFriend('73');
  await f.service.automate('help');
  f.advance(601000);
  f.friendRoster[1] = flaggedFriend('73');
  f.friendRanches[0].hazards = [{ hazard_id: '41', owner: '43', hazard_type: 1 }];
  f.opTimes.push({ op_id: '11009', times_limit: '2', used_times: '0', remaining_times: '2' });
  const next = await f.service.automate('help');
  assert.equal(next.data?.action, 'cleanFriend', JSON.stringify(next));
  assert.equal(f.calls.filter(method => method === 'PutHazard').length, 1);
});

const automaticUpgrade = { upgradeEnabled: true, upgradeFacilityId: '11', upgradeTargetLevel: 2,
  upgradeDailyLimit: 14000, upgradeReserve: 36000 };

test('窝、棚、草料机轮流升级并优先处理到期项目，所有设施共享当日预算', async () => {
  const f = fixture(true);
  f.upgradeExp = 272000;
  f.wallNow = f.time;
  const machine = f.facilities[1];
  const shed = { ...f.facilities[0], instance_id: '33', facility_id: 6002001, module_type: 7,
    ranch: { ranch_inst_id: '33', capacity: 3, husbandry_type: 2, animal_count: 0, animals: [] } };
  f.facilities.push(shed);
  await setOnlyAutomation(f, { ...automaticUpgrade, upgradeDailyLimit: 34000, upgradeReserve: 16000,
    upgradeAdditional: [{ facilityId: '22', targetLevel: 2 }, { facilityId: '33', targetLevel: 2 }] });
  assert.equal((await f.service.automate()).data?.action, 'upgrade');
  assert.equal(f.facilities[0].upgrade_state, 1);
  assert.equal(f.service.schedule().farmAt, f.time() + 10000);
  f.upgradeCost = 6000;
  assert.equal((await f.service.automate()).data?.action, 'upgrade');
  assert.equal(machine.upgrade_state, 1);
  f.advance(11000);
  f.upgradeCost = 14000;
  for (let i = 0; i < 2; i++) assert.equal((await f.service.automate()).data?.action, 'completeUpgrade');
  assert.equal(machine.level, 2);
  assert.equal(f.facilities[0].level, 2);
  assert.equal((await f.service.automate()).data?.action, 'upgrade');
  assert.equal(shed.upgrade_state, 1);
  f.advance(11000);
  assert.equal((await f.service.automate()).data?.action, 'completeUpgrade');
  assert.equal(shed.level, 2);
  assert.equal((await f.service.getAutomation()).data.usage['upgrade:1007'], '34000');
  assert.equal((await f.service.automate()).data?.skipped, true);
  assert.equal(f.writes, 6);
});

test('多设施不重复授权，某一目标报价超限或回执不明不阻塞下一座', async () => {
  for (const timeout of [false, true]) {
    const f = fixture(true);
    f.upgradeExp = 272000;
    for (const row of [{ facilityId: '11', targetLevel: 2 }, { facilityId: '22', targetLevel: 999 }])
      assert.equal((await f.service.setAutomation({ ...automaticUpgrade, upgradeAdditional: [row] })).ok, false);
    await setOnlyAutomation(f, { ...automaticUpgrade, upgradeDailyLimit: timeout ? 20000 : 6000,
      upgradeReserve: 1000, upgradeAdditional: [{ facilityId: '22', targetLevel: 2 }] });
    f.timeout(timeout);
    await f.service.automate();
    assert.equal(f.writes, Number(timeout));
    f.timeout(false);
    f.upgradeCost = 6000;
    const result = await f.make().automate();
    assert.equal(result.data?.outcome, 'confirmed', JSON.stringify(result));
    assert.equal(f.facilities[1].upgrade_state, 1);
    assert.equal(f.writes, Number(timeout) + 1);
  }
});

test('automatic facility upgrade is opt-in, respects manual review and budget, and completes once', async t => {
  const records = ranchLogs(t);
  const f = fixture(true);
  assert.equal((await f.service.getAutomation()).data.policy.upgradeEnabled, false);
  await setOnlyAutomation(f, { ...automaticUpgrade, upgradeReserve: 36001 });
  await f.service.automate();
  assert.equal(f.writes, 0);
  await setOnlyAutomation(f, automaticUpgrade);
  const manual = await f.service.prepare('upgrade', { facilityId: '11' });
  assert.equal(manual.ok, true, manual.error);
  await f.service.automate();
  assert.equal(f.writes, 0);
  f.advance(61000);
  const started = await f.service.automate();
  assert.equal(started.data?.outcome, 'confirmed', started.error);
  assert.equal(started.data.action, 'upgrade');
  assert.equal((await f.service.getAutomation()).data.usage['upgrade:1007'], '14000');
  await f.service.automate();
  assert.equal(f.writes, 1);
  f.advance(11000);
  const done = await f.service.automate();
  assert.equal(done.data?.outcome, 'confirmed', done.error);
  assert.equal(done.data.action, 'completeUpgrade');
  await f.service.automate();
  assert.equal(f.writes, 2);
  const { actionFromLog } = require('../src/services/automation-observability');
  const events = records.map(({ message, meta }) => actionFromLog(message, meta)).filter(Boolean);
  assert.equal(events.length, 2);
  assert.match(events[0].message, /自动开始设施升级/);
  assert.match(events[1].message, /自动完成设施升级/);
});

test('automatic upgrade with an unknown receipt holds its phase through day, policy and connection changes', async () => {
  const f = fixture(true);
  await setOnlyAutomation(f, automaticUpgrade);
  f.timeout('SESSION_CONNECTION_CHANGED');
  const unknown = await f.service.automate();
  assert.equal(unknown.data?.outcome, 'unknown', unknown.error);
  f.timeout(false);
  assert.equal((await f.service.getAutomation()).data.usage['upgrade:1007'], '14000');
  f.advance(86400000);
  f.reconnect();
  f.service = f.make();
  await setOnlyAutomation(f, { ...automaticUpgrade, upgradeDailyLimit: 28000, upgradeReserve: 0 });
  await f.service.automate();
  assert.equal(f.writes, 1);
  assert.equal((await f.service.getAutomation()).data.upgradePending, true);
  const state = await f.service.getState();
  assert.equal(state.data.upgradePending, true);
  assert.equal(state.data.lastOperation, null);
  assert.equal((await f.service.prepare('upgrade', { facilityId: '11' })).code, 'RANCH_TARGET_HELD');
  Object.assign(f.facilities[0], { upgrade_state: 2, upgrade_end_time: String(Math.floor(f.time() / 1000) - 1) });
  const done = await f.service.automate();
  assert.equal(done.data?.outcome, 'confirmed', done.error);
  assert.equal(done.data.action, 'completeUpgrade');
  assert.equal((await f.service.getAutomation()).data.upgradePending, false);
  assert.equal(f.writes, 2);
});

test('automatic upgrade releases an unsent reservation and fences an unknown completion without blocking harvest', async () => {
  const f = fixture(true);
  await setOnlyAutomation(f, automaticUpgrade);
  f.rejectUnsent = true;
  const unsent = await f.service.automate();
  assert.equal(unsent.data?.outcome, 'not_sent', unsent.error);
  assert.equal((await f.service.getAutomation()).data.usage['upgrade:1007'], '0');
  assert.equal(f.writes, 0);
  f.rejectUnsent = false;
  assert.equal((await f.service.automate()).data?.outcome, 'confirmed');
  f.advance(10000);
  f.timeout();
  assert.equal((await f.service.automate()).data?.outcome, 'unknown');
  f.timeout(false);
  f.service = f.make();
  assert.equal((await f.service.automate()).data?.skipped, true);
  assert.equal(f.writes, 2);
  const harvest = await f.service.prepare('harvest', { all: true });
  assert.equal(harvest.ok, true, harvest.error);
  assert.equal((await f.service.execute(harvest.data.id)).data?.outcome, 'confirmed');
  assert.equal((await f.service.prepare('completeUpgrade', { facilityId: '11' })).code, 'RANCH_TARGET_HELD');
  Object.assign(f.facilities[0], { upgrade_state: 0, upgrade_end_time: '0' });
  assert.equal((await f.service.prepare('upgrade', { facilityId: '11' })).code, 'RANCH_TARGET_HELD');
});

test('automatic upgrade targets the selected shed or feed machine and rejects a mixed price', async () => {
  for (const type of [7, 8]) {
    const f = fixture(true);
    f.upgradeExp = 272000;
    const target = type === 7 ? f.facilities[0] : f.facilities[1];
    if (type === 7) Object.assign(target, { facility_id: 6002001, module_type: type });
    Object.assign(target, { upgrade_state: 0, upgrade_end_time: '0' });
    f.upgradeCost = type === 7 ? 14000 : 6000;
    f.upgradeCosts = [{ id: '1007', count: String(f.upgradeCost) }, { id: '1102', count: '1' }];
    await setOnlyAutomation(f, { ...automaticUpgrade, upgradeFacilityId: target.instance_id });
    await f.service.automate();
    assert.equal(f.writes, 0);
    delete f.upgradeCosts;
    assert.equal((await f.service.automate()).data?.outcome, 'confirmed');
    f.advance(10000);
    const completed = await f.service.automate();
    assert.equal(completed.data?.outcome, 'confirmed', completed.error);
    assert.equal(completed.data.snapshot.facilities.find(row => row.id === target.instance_id).level, 2);
    assert.equal(f.writes, 2);
  }
});

test('declined upgrade consumes its attempt budget without a success event or a repeat detail request', async t => {
  const records = ranchLogs(t);
  const f = fixture(true);
  await setOnlyAutomation(f, automaticUpgrade);
  f.rejectUpgrade = true;
  const decline = await f.service.automate();
  assert.equal(decline.data?.outcome, 'rejected', decline.error);
  const current = (await f.service.getAutomation()).data;
  assert.equal(current.upgradePending, false);
  assert.equal(current.usage['upgrade:1007'], '14000');
  const details = f.calls.filter(method => method === 'GetFacilityDetail').length;
  f.advance(61000);
  await f.service.automate();
  assert.equal(f.calls.filter(method => method === 'GetFacilityDetail').length, details);
  assert.equal(f.writes, 1);
  const { actionFromLog } = require('../src/services/automation-observability');
  assert.equal(records.filter(({ message, meta }) => actionFromLog(message, meta)).length, 0);
});

test('牧场罐头遵守真实场景优先级与通信余量，解除后沿原轮转恢复', async () => {
  for (const gate of ['farmPriority', 'sceneWindowCount']) {
    const f = fixture();
    f.realScene = true;
    await setOnlyAutomation(f, canRule);
    stockCans(f);
    f[gate] = gate === 'farmPriority' ? true : 70;
    await f.service.automate();
    assert.deepEqual(f.calls, []);
    assert.equal((await f.service.getAutomation()).data.canPending, false);
    delete f[gate];
    f.advance(60000);
    f.facilities[0].ranch.animals[0].grow_ready_at_ms = String(f.time() + 300000);
    const result = await f.service.automate();
    assert.equal(result.data?.outcome, 'confirmed', JSON.stringify(result));
    assert.deepEqual(f.calls, ['PlayerSceneLogin', 'GetBag', 'FeedAnimal', 'AllCells', 'GetBag', 'PlayerSceneLogin']);
    assert.equal(f.writes, 1);
  }
});

test('牧场罐头拒绝信号冲突或缺少拒绝凭据时保持预占，跨重建不重放', async () => {
  for (const flags of [
    { isServerBusinessError: true },
    { isServerBusinessError: true, serverErrorCode: 11, unknown: true },
    { isGovernedRejection: true, governedReason: 'budget_method', isServerBusinessError: true, serverErrorCode: 11 },
    { isLocalRequestRejection: true, outcome: 'not_sent', unknown: true },
    { isGovernedRejection: true },
  ]) {
    const f = fixture();
    await setOnlyAutomation(f, canRule);
    stockCans(f);
    f.onCan = () => { throw Object.assign(new Error('ambiguous'), flags); };
    assert.equal((await f.service.automate()).data.outcome, 'unknown');
    const replacement = f.make();
    assert.equal((await replacement.getAutomation()).data.canPending, true);
    await replacement.automate();
    assert.equal(f.writes, 1);
  }
});

test('牧场罐头现场拒绝、预算未发不计费，账户、策略或日期变化不得沿用原许可', async () => {
  for (const mode of ['rejected', 'not_sent', 'queue', 'day', 'disabled', 'connection', 'pause']) {
    const f = fixture();
    await setOnlyAutomation(f, canRule);
    stockCans(f);
    if (mode === 'rejected') f.onCan = () => { throw Object.assign(new Error('declined'), { isServerBusinessError: true, serverErrorCode: 11 }); };
    else if (mode === 'not_sent') f.rejectUnsent = true;
    else if (mode === 'queue') f.queueFull = true;
    else {
      f.onRead = async method => {
        if (method !== 'GetBag') return;
        if (mode === 'day') f.advance(86400000);
        if (mode === 'disabled') await f.service.setAutomation({ ...canRule, enabled: false });
        if (mode === 'connection') f.reconnect();
        if (mode === 'pause') f.allow(false);
      };
    }
    const result = await f.service.automate();
    assert.equal(f.writes, mode === 'rejected' ? 1 : 0, mode);
    if (['rejected', 'not_sent'].includes(mode)) assert.equal(result.data?.outcome, mode);
    if (mode === 'queue') assert.equal(result.data?.outcome, 'not_sent');
    const saved = (await f.make().getAutomation()).data;
    assert.equal(saved.canPending, false);
    assert.equal(Number(saved.usage['feedCan:7003'] || 0), 0);
    if (mode === 'not_sent' || mode === 'queue') {
      f.rejectUnsent = false;
      f.queueFull = false;
      assert.equal((await f.service.automate()).data.outcome, 'confirmed');
    }
  }
});

test('牧场罐头未知扣款跨重建和跨日只暂停罐头，不妨碍自家收获或复用原单', async () => {
  const f = fixture();
  await setOnlyAutomation(f, { ...canRule, canDailyMinutes: 60 });
  const { animal, bucket } = stockCans(f, 900);
  f.timeout();
  const lost = (await f.service.automate()).data;
  assert.equal(lost.outcome, 'unknown');
  assert.equal((await f.service.getAutomation()).data.usage['feedCan:7003'], '300');
  f.timeout(false);
  const service = f.make();
  assert.equal((await service.getAutomation()).data.canPending, true);
  assert.equal((await service.automate()).data.skipped, true);
  assert.equal(f.writes, 1);
  await service.execute(lost.id);
  assert.equal(f.writes, 1);
  await service.setAutomation({ ...(await service.getAutomation()).data.policy, harvest: true });
  assert.equal((await service.automate()).data.action, 'harvest');
  assert.equal(f.calls.filter(method => method === 'FeedAnimal').length, 1);
  await service.setAutomation({ ...(await service.getAutomation()).data.policy, harvest: false });
  f.advance(86400000);
  animal.grow_ready_at_ms = String(f.time() + 300000);
  await service.automate();
  assert.equal((await service.getAutomation()).data.canPending, true);
  assert.equal(f.calls.filter(method => method === 'FeedAnimal').length, 1);
  animal.stage = 3;
  await service.getState();
  assert.equal((await service.getAutomation()).data.canPending, true);
  bucket.count = '602';
  await service.getState();
  assert.equal((await service.getAutomation()).data.canPending, false);
  assert.equal((await service.getOperation(lost.id)).data.outcome, 'replanned');
  assert.equal(f.calls.filter(method => method === 'FeedAnimal').length, 1);
});

test('牧场罐头回执错目标、迟到、重入和断线不得覆盖后续操作或按成功结算', async () => {
  for (const mode of ['mismatch', 'disconnect', 'late']) {
    const f = fixture();
    await setOnlyAutomation(f, canRule);
    const { animal } = stockCans(f);
    if (mode === 'mismatch') f.mutateReply = reply => ({ ...reply, op_results: [{ ...reply.op_results[0], target_id: '8' }] });
    if (mode === 'disconnect') f.beforeWrite(() => f.reconnect(88));
    if (mode === 'late') {
      const original = f.onCan;
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      let ready;
      const started = new Promise(resolve => { ready = resolve; });
      f.onCan = async (...args) => { ready(); await gate; return original(...args); };
      const pending = f.service.automate();
      await started;
      try {
        const newer = f.make();
        assert.equal((await f.service.automate()).data.skipped, true);
        await newer.automate();
        assert.equal(f.writes, 1);
        await newer.setAutomation({ ...(await newer.getAutomation()).data.policy, harvest: true });
        const other = (await newer.automate()).data;
        assert.equal(other.action, 'harvest');
        release();
        const confirmed = (await pending).data;
        assert.equal(confirmed.outcome, 'confirmed');
        assert.equal(JSON.parse(fs.readFileSync(f.file)).lastOperation.id, other.id);
        assert.equal((await newer.getAutomation()).data.usage['feedCan:7003'], '298');
        await newer.execute(confirmed.id);
        assert.equal(f.calls.filter(method => method === 'FeedAnimal').length, 1);
      } finally { release(); }
      continue;
    }
    const res = (await f.service.automate()).data;
    assert.equal(res.outcome, 'unknown');
    f.reconnect(42);
    animal.can_feed = true;
    const saved = (await f.service.getAutomation()).data;
    assert.equal(saved.canPending, true);
    assert.equal(saved.usage['feedCan:7003'], '300');
    await f.make().automate();
    assert.equal(f.writes, 1);
  }
});

test('牧场罐头补罐回执丢失后同时核对原批次和桶增量，不把后来观察当作原单成功', async () => {
  const f = fixture();
  await setOnlyAutomation(f, { ...canRule, canRefill: true, canRefillDailyLimit: 3, canRefillReserve: 0 });
  const { bucket, stack } = stockCans(f, 0);
  f.timeout();
  const result = (await f.service.automate()).data;
  assert.equal(result.outcome, 'unknown');
  f.timeout(false);
  const service = f.make();
  bucket.count = '3600';
  await service.automate();
  assert.equal((await service.getAutomation()).data.canPending, true);
  stack.count = '1';
  bucket.count = '3599';
  await service.getState();
  assert.equal((await service.getAutomation()).data.canPending, true);
  bucket.count = '3600';
  await service.getState();
  assert.equal((await service.getOperation(result.id)).data.outcome, 'replanned');
  assert.equal((await service.getAutomation()).data.canPending, false);
  assert.equal((await service.getAutomation()).data.usage['fillCan:80021'], '1');
  assert.equal(f.writes, 1);
});

test('three days relax only the currency lock and missing timestamps start at first observation', async () => {
  const f = fixture();
  await quoteBuy(f);
  const stored = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  const now = f.time();
  stored.autoOperationHolds = {
    fresh: { owner: '42', action: 'buy', keys: ['70001'], limits: { 70001: '3' }, currencies: ['1007'], at: now - 1000 },
    stale: { owner: '42', action: 'buy', keys: ['60001'], limits: { 60001: '3' }, currencies: ['1007'], at: now - 4 * 24 * 60 * 60 * 1000 },
    noTime: { owner: '42', action: 'buy', keys: ['60002'], limits: { 60002: '3' }, currencies: ['1007'] },
  };
  fs.writeFileSync(f.file, JSON.stringify(stored));
  await f.service.getState();
  const after = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  const { stale, fresh, noTime } = after.autoOperationHolds;
  const { blocks } = require('../src/services/ranch-own-operation-review');
  const buy = id => ({ action: 'buy', costItems: [{ id: '1007' }], expectedRewards: [{ id }] });
  assert.equal(blocks({ stale }, '42', buy('60001')), true);
  assert.equal(blocks({ stale }, '42', buy('60002')), false);
  assert.equal(blocks({ fresh }, '42', buy('60002')), true);
  assert.equal(noTime.at, now);
  await f.make().getState();
  assert.equal(JSON.parse(fs.readFileSync(f.file)).autoOperationHolds.noTime.at, now);
  f.products.push({ id: '60001', uid: '444', count: '3' });
  await f.service.getState();
  assert.equal(JSON.parse(fs.readFileSync(f.file)).autoOperationHolds.stale, undefined);
  assert.ok(after.autoOperationHolds.fresh, 'recent buy hold must remain');
  assert.ok(after.autoOperationHolds.noTime, 'legacy hold without timestamp must remain');
});

test('unknown buy hold is not cleared by four days alone', async () => {
  const f = fixture();
  await quoteBuy(f);
  const stored = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  stored.autoOperationHolds = {
    pending: { owner: '42', action: 'buy', keys: ['60001'], limits: { 60001: '3' }, currencies: ['1007'], at: f.time() - 4 * 86400000 },
  };
  fs.writeFileSync(f.file, JSON.stringify(stored));
  await f.service.getState();
  const after = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  assert.ok(after.autoOperationHolds.pending, 'no delivery evidence for 60001');
});

test('集市核实化肥进入农场背包，须有同场回执、限购、扣费和跨场库存净增', async () => {
  for (const key of ['success', 'empty', 'stale', 'short', 'extra', 'malformed', 'offline', 'reconnect', 'wallet', 'card', 'award', 'wrongKind', 'otherAccount', 'restore', 'piles']) {
    const f = marketFixture();
    f.skipMarketCredit = true;
    f.realScene = ['success', 'empty', 'piles', 'restore'].includes(key);
    if (key === 'restore') f.beforeWrite(() => { f.failRestore = true; });
    const target = key === 'wrongKind' ? '7001' : '80011';
    f.market.goods[0].item_id = target;
    if (key === 'wallet') f.exchangePrice = 7;
    if (key === 'card') f.mutateReply = reply => ({ ...reply, card: { ...reply.card, limit_used: 1 } });
    if (key === 'award') f.mutateReply = reply => ({ ...reply, awards: [] });
    let calls = 0;
    f.farmBag = async () => {
      calls++;
      assert.equal(f.writes, calls - 1);
      if (f.realScene) assert.equal(f.calls.at(-1), 'PlayerSceneLogin');
      if (calls > 1 && key === 'offline') throw new Error('read failed');
      if (calls > 1 && key === 'reconnect') f.reconnect();
      if (calls > 1 && key === 'malformed') return {};
      const delta = { stale: 0, short: 3, extra: 5 }[key] ?? 4;
      const stock = key === 'empty' ? [] : [{ id: 80011, count: 12 }, { id: '80011', count: '10' }];
      if (key === 'piles') stock.push({ id: 80011, count: '9007199254740993' });
      if (calls > 1) stock.push({ id: 80011, count: delta });
      if (calls > 1 && key === 'otherAccount') f.reconnect(43);
      return { item_bag: { items: stock } };
    };
    await setOnlyAutomation(f, { ...marketRule, marketItemIds: [target] });
    const result = await f.service.automate();
    const verified = ['success', 'empty', 'piles'].includes(key);
    const expected = verified ? 'confirmed' : 'unknown';
    assert.equal(result.data?.outcome, expected, key);
    assert.equal(calls, key === 'wrongKind' ? 0 : ['wallet', 'card', 'award', 'restore'].includes(key) ? 1 : 2, key);
    const ledger = JSON.parse(fs.readFileSync(f.file));
    assert.equal(Object.values(ledger.marketOrders)[0].outcome, expected, key);
    assert.equal(ledger.lastOperation.outcome, expected);
    assert.equal(ledger.quotes.at(-1).status, expected);
    if (verified) {
      assert.equal(result.data.completed, 2);
      assert.equal(result.data.rewards[0].count, '4');
      assert.equal(result.data.costs[0].count, '16');
      assert.match(result.data.message, /农场背包/);
    }
    f.advance(31000);
    if (key === 'restore') { f.failRestore = false; f.reconnect(); }
    if (key === 'otherAccount') f.reconnect(42);
    const replacement = f.make();
    assert.equal((await replacement.getState('market')).data.market.goods[0].held, expected);
    await replacement.automate();
    assert.equal(f.writes, 1, key);
    assert.equal((await replacement.getAutomation()).data.usage['exchange:7002'], '16');
  }
});

test('农场背包首读异常时不下单，不把缺少容器算作零库存', async () => {
  for (const first of [{}, { item_bag: { items: [{ id: 80011, count: -1 }] } }, { item_bag: { items: [{ id: 80011, count: Number.MAX_SAFE_INTEGER + 1 }] } }]) {
    const f = marketFixture();
    f.farmBag = async () => first;
    await setOnlyAutomation(f, marketRule);
    await f.service.automate();
    assert.equal(f.writes, 0);
    assert.equal(f.cubs.get('7002'), 30);
  }
});

function advancedRanch(level, facility = 6001008) {
  const f = fixture(true);
  const manual = require('../src/services/ranch-model').metadata;
  f.upgradeExp = manual.levels.at(-1).exp + 1000;
  f.realScene = true;
  f.unlockThrough = level;
  f.goods = () => manual.goods.filter(row => row.shop_id === 5).map(row => ({
    id: row.id, item_id: row.item_id, item_count: 1, unlocked: row.ranch_level <= f.unlockThrough, price: 30000,
    conds: [{ type: 3, param: row.ranch_level }],
  }));
  const own = manual.facilities.find(row => row.facility_id === facility);
  const i = facility > 7000000 ? 1 : 0;
  const target = f.facilities[i];
  Object.assign(target, { facility_id: facility, level: own.level, capacity: own.capacity, module_type: i ? 8 : facility >= 6002000 ? 7 : 6 });
  if (target.ranch) target.ranch.capacity = own.capacity;
  f.upgradeInput = { facilityId: target.instance_id };
  f.readLevels = () => f.calls.filter(method => method === 'ShopInfo').length;
  return f;
}

test('高等级窝、棚和牧草机在当前场景预算内核实等级，升级前复核，确认后不重复提交', async () => {
  for (const [id, through] of [[6001008, 67], [6001009, 77], [6002008, 75], [6002009, 85], [7001008, 72], [7001009, 82]]) {
    const f = advancedRanch(through, id);
    const result = await f.service.getState('overview');
    assert(result.ok, result.error);
    const current = result.data.facilities.find(x => x.id === f.upgradeInput.facilityId);
    assert.equal(result.data.level, through);
    assert(current.upgrade.canStart, current.upgrade.reason);
    assert.equal(current.maxLevel, 10);
    assert.equal(f.readLevels(), 1);
    assert.equal((await f.service.getState('animals')).data.level, through);
    assert.equal(f.readLevels(), 1);
    const quote = await f.service.prepare('upgrade', f.upgradeInput);
    assert(quote.ok, quote.error);
    assert.equal(f.readLevels(), 2);
    const success = await f.service.execute(quote.data.id);
    assert(success.ok && success.data.outcome === 'confirmed', success.error || success.data?.outcome);
    assert.equal(f.readLevels(), 3);
    await f.service.execute(quote.data.id);
    assert.equal(f.writes, 1);
    assert.equal(f.calls.at(-1), 'PlayerSceneLogin');
  }
});

test('高级牧场不跨号或跨经验复用资格，资格撤回、商店不完整和断线时不花金券', async () => {
  const f = advancedRanch(87);
  const read = async () => {
    const result = await f.service.getState('animals');
    assert(result.ok, result.error);
    return result.data.level;
  };
  assert.equal(await read(), 87);
  assert.equal((await f.service.getState('tasks')).data.level, 87);
  assert.equal(f.readLevels(), 1);
  f.reconnect('81'); f.unlockThrough = 72;
  assert.equal((await f.service.getState('tasks')).data.level, 65);
  assert.equal(f.readLevels(), 1);
  assert.equal(await read(), 72);
  f.upgradeExp++; f.unlockThrough = 77;
  assert.equal(await read(), 77);
  f.advance(61000); f.unlockThrough = 82;
  assert.equal(await read(), 82);
  assert.equal(f.readLevels(), 4);
  const quote = await f.service.prepare('upgrade', f.upgradeInput);
  assert(quote.ok, quote.error);
  f.unlockThrough = 65;
  assert.equal((await f.service.execute(quote.data.id)).ok, false);
  assert.equal(await read(), 65);
  f.goods = () => [];
  assert.equal((await f.service.prepare('upgrade', f.upgradeInput)).ok, false);
  f.onRead = method => { if (method === 'ShopInfo') throw new Error('unavailable'); };
  assert.equal((await f.service.prepare('upgrade', f.upgradeInput)).ok, false);
  assert.equal(f.writes, 0);
});

test('普通等级与早期建筑无需补查商店，缺少场景地块时优先预留农场恢复额度', async () => {
  const f = advancedRanch(87);
  f.upgradeExp = 40000;
  const normal = await f.service.getState('overview');
  assert(normal.ok, normal.error);
  assert.equal(f.readLevels(), 0);
  const early = advancedRanch(87, 6001001);
  assert.equal((await early.service.prepare('upgrade', early.upgradeInput)).ok, true);
  assert.equal(early.readLevels(), 0);
  const noCells = advancedRanch(87);
  noCells.realScene = false;
  const snapshot = await noCells.service.getState('animals');
  assert(snapshot.ok && !snapshot.data.facilities[0].upgrade.canStart);
  assert.equal(noCells.readLevels(), 0);
  assert.equal(noCells.writes, 0);
});

test('九到十级托管按真实升级量级预留金券，超预算不启动，完成后到目标停止', async () => {
  for (const [id, gate, price] of [[6001009, 77, 11700000], [6002009, 85, 11700000], [7001009, 82, 4686000]]) {
    const f = advancedRanch(gate, id);
    f.wallNow = f.time;
    f.gold(price + 750000);
    f.upgradeCost = price;
    const policy = { ...automaticUpgrade, upgradeFacilityId: f.upgradeInput.facilityId, upgradeTargetLevel: 10,
      upgradeDailyLimit: price, upgradeReserve: 750000 };
    await setOnlyAutomation(f, { ...policy, upgradeDailyLimit: price - 1 });
    await f.service.automate();
    assert.equal(f.writes, 0);
    await setOnlyAutomation(f, { ...policy, upgradeReserve: 750001 });
    await f.service.automate();
    assert.equal(f.writes, 0);
    await setOnlyAutomation(f, policy);
    const started = await f.service.automate();
    assert.equal(started.data?.action, 'upgrade', JSON.stringify(started).slice(0, 300));
    assert.equal(f.writes, 1);
    f.advance(12000);
    const finish = await f.service.automate();
    assert.equal(finish.data?.action, 'completeUpgrade');
    assert.equal(f.facilities.find(x => x.instance_id === f.upgradeInput.facilityId).level, 10);
    f.advance(31000);
    await f.service.automate();
    assert.equal(f.writes, 2);
    assert.equal(f.calls.filter(method => method === 'UpgradeBuilding').length, 1);
  }
});

function activeLevelGoal(goal, id, at) {
  return { id: String(id), group: '2001', task_type: 4, desc: '等级提升至' + goal + '级',
    is_unlocked: true, total_progress: String(goal), progress: String(at) };
}

test('两档幼崽之间由成长进度确认牧草机和棚升级，每次报价及执行均重新读取', async () => {
  for (const [facility, mark, required, goal, id] of [[7001008, 69, 70, 70, 300134], [6002008, 72, 73, 74, 300140],
    [7001009, 79, 80, 80, 300147], [6002009, 82, 83, 84, 300153]]) {
    const f = advancedRanch(mark, facility);
    f.tasks.push(activeLevelGoal(goal, id, required));
    const show = await f.service.getState('overview');
    assert(show.ok, show.error);
    assert.equal(show.data.level, required);
    const preview = (await f.service.getState('animals')).data;
    assert.equal(preview.level, required);
    assert.equal(preview.tasks, null);
    assert(preview.facilities.find(row => row.id === f.upgradeInput.facilityId).upgrade.canStart);
    const quote = await f.service.prepare('upgrade', f.upgradeInput);
    assert(quote.ok, quote.error);
    const outcome = await f.service.execute(quote.data.id);
    assert(outcome.ok && outcome.data.outcome === 'confirmed', outcome.error || outcome.data?.outcome);
    assert.equal(f.calls.filter(m => m === 'TaskInfo').length, 3);
    assert.equal(f.readLevels(), 1);
    await f.service.execute(quote.data.id);
    assert.equal(f.writes, 1);
    assert.equal(f.calls.at(-1), 'PlayerSceneLogin');
  }
});

test('等级进度跨连接、过期、经验变化、任务消失或执行前回退均不扣金券', async () => {
  for (const invalidate of [f => f.reconnect('89'), f => f.advance(61000), f => f.upgradeExp++,
    f => f.tasks.pop(), f => { f.tasks[0].is_unlocked = false; }, f => { f.tasks[0].progress = '82'; },
    f => { f.tasks[0].desc = '棚升至10级'; }]) {
    const f = advancedRanch(82, 6002009);
    f.tasks.push(activeLevelGoal(84, 300153, 83));
    const show = async () => (await f.service.getState('animals')).data;
    assert.equal((await show()).level, 82);
    assert.equal((await show()).level, 83);
    assert.equal((await show()).level, 83);
    assert.equal(f.calls.filter(m => m === 'TaskInfo').length, 1);
    const quote = await f.service.prepare('upgrade', f.upgradeInput);
    assert(quote.ok, quote.error);
    invalidate(f);
    const result = await f.service.execute(quote.data.id);
    assert.equal(result.ok, false);
    assert.equal(f.writes, 0);
  }
});

test('按游戏剩余额度可超过三次，满栏暂停，换日和重启按回执核对总量', async () => {
  const f = await mosquitoFixture({ mosquitoDailyLimit: 0 });
  const op = f.opTimes[0];
  Object.assign(op, { times_limit: '8', used_times: '3', remaining_times: '5' });
  const attempt = async () => {
    f.advance(601000);
    await f.make().automate('help');
  };
  const complete = async () => {
    const before = f.writes;
    await attempt();
    assert.equal(f.writes, before + 1);
    op.used_times = String(Number(op.used_times) + 1);
    op.remaining_times = String(Number(op.remaining_times) - 1);
    const state = (await f.make().getAutomation()).data;
    assert.equal(state.mosquitoRemaining, op.remaining_times);
  };
  for (let i = 0; i < 3; i++) await complete();
  await attempt();
  assert.equal(f.writes, 3, '共用同一窝舍的三只还在，不能再放');
  f.friendRanches[0].hazards = [];
  await complete();
  await complete();
  assert.equal(f.writes, 5);
  await attempt();
  assert.equal(f.writes, 5, '剩余次数耗尽，即使窝舍有空位也不能放');
  Object.assign(op, { used_times: '7', remaining_times: '1' });
  await attempt();
  assert.equal(f.writes, 5, '清空后仍然不能复用当天过期的额度');
  f.advance(86400000);
  assert.equal((await f.make().getAutomation()).data.mosquitoRemaining, undefined);
  await complete();
  assert.equal((await f.make().getAutomation()).data.usage.mosquito, '1');
});

test('指定好友默认使用游戏额度，保留更低的自定次数并拒绝过期的次数信息', async () => {
  const f = await mosquitoFixture({ mosquitoDailyLimit: undefined });
  assert.equal((await f.service.getAutomation()).data.policy.mosquitoDailyLimit, 0);
  await f.service.automate('help');
  assert.equal(f.writes, 1);
  f.friendRanches[0].hazards = [];
  f.advance(601000);
  await f.make().automate('help');
  assert.equal(f.writes, 1, '相同额度未被重复使用');
  assert.equal((await f.make().getAutomation()).data.usage.mosquito, '1');
  const manual = await mosquitoFixture({ mosquitoDailyLimit: 7 });
  assert.equal((await manual.make().getAutomation()).data.policy.mosquitoDailyLimit, 7);
});

test('自动出售同名普通与闪耀产物分别按批定价，重放不复卖并保留装扮', async () => {
  const f = fixture();
  const fromDuck = { src_item_id: '1060002', src_animal_id: '60002', shine_item: '67002', shine_weight: 35 };
  const stack = (uid, id, count, price, mark) => saleStack(uid, id, count, {
    show: { sells: [{ id: '1007', count: String(price) }] }, item_detail: { ranch_product: mark },
  });
  f.products.push(stack('411', '1060002', 3, 11, fromDuck), stack('412', '1060002', 2, 7, {}),
    stack('413', '2060002', 1, 900, { ...fromDuck, src_item_id: '2060002' }),
    stack('414', '67002', 1, 35, {}), stack('415', '1060004', 5, 12, {
      src_item_id: '1060004', src_animal_id: '60004', shine_item: '67004', shine_weight: 12,
    }));
  await setOnlyAutomation(f, { sellProducts: true });
  const result = await f.service.automate();
  assert.equal(result.data.outcome, 'confirmed');
  assert.deepEqual(f.products.map(row => row.count), ['0', '0', '1', '1', '0']);
  assert.deepEqual(result.data.rewards.map(row => [row.id, row.count]), [['1007', '107']]);
  assert.equal((await f.service.getAutomation()).data.usage['sell:1060002'], '5');
  assert.equal((await f.make().execute(result.data.id)).data.replayed, true);
  f.advance(300001);
  assert.equal((await f.service.automate()).data.skipped, true);
  assert.equal(f.writes, 1);
});

test('同一批次在确认前失去闪耀来源时即使单价相同也要重新核对', async () => {
  const f = fixture();
  const product = { src_item_id: '1060003', src_animal_id: '60003', shine_item: '67003', shine_weight: 15 };
  f.products.push(saleStack('455', '1060003', 4, { item_detail: { ranch_product: product } }));
  const quote = await f.service.prepare('sell', { all: true });
  assert.equal(quote.data.costItems[0].shineSource, '闪耀鹅');
  f.products[0].item_detail = { ranch_product: { src_item_id: '1060003' } };
  assert.equal((await f.service.execute(quote.data.id)).code, 'RANCH_STATE_CHANGED');
  assert.equal(f.writes, 0);
});

test('同名普通与闪耀鸭蛋分开列示，同来源多批按各自单价核价和扣减', async () => {
  const f = fixture();
  const mark = { src_item_id: '1060002', src_animal_id: '60002', shine_item: '67002', shine_weight: 8 };
  const eggs = (uid, count, price, shiny) => saleStack(uid, '1060002', count, {
    show: { sells: [{ id: '1007', count: String(price) }] }, ...(shiny && { item_detail: { ranch_product: mark } }),
  });
  f.products.push(eggs('555', 2, 6, true), eggs('556', 2, 4, false), eggs('557', 3, 7, true));
  const quote = await f.service.prepare('sell', { all: true });
  assert.deepEqual(quote.data.costItems.map(x => [x.shineSource || '普通', x.count]), [['普通', '2'], ['闪耀鸭', '5']]);
  assert.equal(quote.data.expectedRewards[0].count, '41');
  const result = await f.service.execute(quote.data.id);
  assert.equal(result.data.outcome, 'confirmed');
  assert.equal(result.data.rewards[0].count, '41');
  assert.equal(f.writes, 1);
});

test('只收获闪耀货架产物也优先触发出售，未开启出售的账号不交易', async () => {
  for (const sellProducts of [false, true]) {
    const f = fixture();
    await setOnlyAutomation(f, { harvest: true, sellProducts });
    f.beforeWrite(() => {
      if (f.writes === 0) f.products.push(saleStack('588', '1060005', 3, {
        item_detail: { ranch_product: { src_item_id: '1060005', src_animal_id: '60005', shine_item: '67005', shine_weight: 8 } },
        show: { sells: [{ id: '1007', count: '8' }] },
      }));
    });
    assert.equal((await f.service.automate()).data.action, 'harvest');
    assert.equal(f.products[0].count, '3');
    f.advance(31000);
    const next = await f.service.automate();
    if (sellProducts) {
      assert.equal(next.data.action, 'sell');
      assert.equal(next.data.outcome, 'confirmed');
      assert.equal(next.data.rewards[0].count, '24');
    }
    assert.equal(f.products[0].count, sellProducts ? '0' : '3');
    assert.equal(f.calls.filter(x => x === 'Sell').length, sellProducts ? 1 : 0);
  }
});

const dualCans = { ...canRule, canDailyMinutes: 10, canAdditional: [{ ranchId: '33', stage: 3 }] };

async function setupDualCans(overrides = {}, seconds = 900) {
  const f = fixture();
  f.wallNow = f.time;
  await setOnlyAutomation(f, { ...dualCans, ...overrides });
  const { animal, bucket, stack } = stockCans(f, seconds);
  const shed = stockRoom('33', 2, 3);
  const other = { ranch_inst_id: '33', animal_inst_id: 8, animal_id: '70001', stage: 3,
    can_feed: true, limited_can_used: false, produce_ready_at_ms: String(f.time() + 240000) };
  shed.ranch.animal_count = 1;
  shed.ranch.animals.push(other);
  f.facilities.push(shed);
  const orders = [];
  const initial = f.onCan;
  f.onCan = (method, request) => {
    if (method === 'Use') return initial(method, request);
    const [{ ranch_inst_id: id, animal_inst_id: target }] = request.targets;
    assert.equal(request.targets.length, 1);
    assert.equal(request.bucket_type, 2);
    const chosen = id === '11' ? animal : other;
    assert.equal(id, chosen.ranch_inst_id);
    assert.equal(target, chosen.animal_inst_id);
    const used = id === '11' ? 284 : 222;
    bucket.count = String(Number(bucket.count) - used);
    chosen.can_feed = false;
    orders.push(id);
    return { op_results: [{ facility_inst_id: id, kind: 1, target_id: String(target), costs: [{ id: bucket.id, count: String(used) }] }],
      deduct_secs: String(used), bucket_remain_secs: bucket.count };
  };
  return { f, orders, animal, other, stack, bucket };
}

test('多栏罐头同轮分次核对窝和棚，确认后轮到下一栏，保留一次操作一单', async () => {
  const { f, orders, animal } = await setupDualCans();
  f.realScene = true;
  const first = await f.service.automate();
  assert.equal(first.data?.outcome, 'confirmed', JSON.stringify(first));
  assert.deepEqual(orders, ['11']);
  assert.equal(f.service.schedule().farmAt, f.time() + 3000);
  animal.can_feed = true;
  await f.service.automate();
  assert.equal(f.writes, 1);
  f.advance(3000);
  assert.equal((await f.service.automate()).data?.outcome, 'confirmed');
  assert.deepEqual(orders, ['11', '33']);
  assert.equal(f.service.schedule().farmAt, Infinity);
  assert.deepEqual(f.leases, [9, 9]);
  const saved = (await f.make().getAutomation()).data;
  assert.deepEqual(saved.policy.canAdditional, dualCans.canAdditional);
  assert.equal(saved.usage['feedCan:7003'], '506');
  assert.equal(saved.nextCanRanchId, '11');
  assert.equal(f.writes, 2);
});

test('多栏罐头跨重启轮转，第二栏可用额度按第一栏的实扣结算', async () => {
  for (const minutes of [8, 10]) {
    const { f, orders, animal } = await setupDualCans({ canDailyMinutes: minutes });
    assert.equal((await f.service.automate()).data?.outcome, 'confirmed');
    animal.can_feed = true;
    f.advance(3000);
    const service = f.make();
    assert.equal((await service.getAutomation()).data.nextCanRanchId, '33');
    await service.automate();
    assert.deepEqual(orders, minutes === 8 ? ['11'] : ['11', '33']);
    assert.equal((await service.getAutomation()).data.usage['feedCan:7003'], minutes === 8 ? '284' : '506');
  }
});

test('多栏罐头移除、换号、阶段变化及静默会中断连续加速', async () => {
  for (const mode of ['remove', 'disable', 'owner', 'expired', 'pause', 'stage']) {
    const { f, orders, other } = await setupDualCans();
    await f.service.automate();
    f.advance(3000);
    if (mode === 'remove') await setOnlyAutomation(f, canRule);
    if (mode === 'disable') await setOnlyAutomation(f, { ...dualCans, canEnabled: false });
    if (mode === 'owner') f.reconnect(99);
    if (mode === 'expired') other.produce_ready_at_ms = String(f.time() + 1000);
    if (mode === 'pause') f.allow(false);
    if (mode === 'stage') other.stage = 4;
    if (['owner', 'remove', 'disable'].includes(mode)) assert.equal(f.service.schedule().farmAt, Infinity);
    await f.service.automate();
    assert.deepEqual(orders, ['11'], mode);
    assert.equal(f.writes, 1);
  }
});

test('多栏罐头共用一次补罐额度，每次喂养都在新的场景重查', async () => {
  const { f, orders, stack } = await setupDualCans({ canRefill: true, canRefillDailyLimit: 1, canRefillReserve: 1 }, 0);
  for (const action of ['fillCan', 'feedCan', 'feedCan']) {
    const result = await f.service.automate();
    assert.equal(result.data?.action, action, JSON.stringify(result));
    assert.equal(result.data?.outcome, 'confirmed');
    f.advance(3000);
  }
  assert.deepEqual(orders, ['11', '33']);
  const usage = (await f.service.getAutomation()).data.usage;
  assert.deepEqual([usage['fillCan:80021'], usage['feedCan:7003']], ['1', '506']);
  assert.equal(stack.count, '1');
  assert.equal(f.calls.filter(method => method === 'GetBag').length, 6);
  assert.ok(!f.calls.includes('ShopInfo'));
});

test('多栏罐头不接受重复、缺少主栏、非法阶段和损失精度的编号，单栏旧设置不扩大范围', async () => {
  const f = fixture();
  for (const canAdditional of [null, {}, [{ ranchId: '11', stage: 3 }], [{ ranchId: '011', stage: 2 }],
    [{ ranchId: '33', stage: 0 }], [{ ranchId: '33', stage: 5 }], [{ ranchId: '33', stage: '2' }],
    [{ ranchId: '0', stage: 3 }], [{ ranchId: 9007199254740992, stage: 3 }], [...dualCans.canAdditional, ...dualCans.canAdditional]]) {
    assert.equal((await f.service.setAutomation({ ...dualCans, canAdditional })).ok, false);
  }
  assert.equal((await f.service.setAutomation({ ...dualCans, canRanchId: '' })).ok, false);
  await setOnlyAutomation(f, dualCans);
  await f.service.setAutomation({ ...canRule, enabled: true });
  assert.deepEqual((await f.make().getAutomation()).data.policy.canAdditional, []);
  assert.equal(f.writes, 0);
});

test('静默期只派发自家到点工作，农场抢收优先，退出后仍处理积压的好友和普通巡查', async () => {
  const { createRanchScheduler } = require('../src/services/ranch-scheduler');
  let at = 10000;
  let quietAt = 14000;
  let priority = true;
  let delay;
  const turns = [];
  const scheduler = createRanchScheduler({
    now: () => at, ready: () => true, pauseMs: () => Math.max(0, 30000 - at),
    read: () => ({ farm: true, help: true, steal: true, quietAt }),
    retryMs: () => 2000, farmStrikeDue: () => priority,
    run: lane => { turns.push(lane); quietAt = Infinity; },
    arm: ms => { delay = ms; }, cancel() {},
  });
  scheduler.start();
  for (const lane of ['help', 'farm', 'steal']) scheduler.offer(lane);
  assert.equal(delay, 4000);
  at += delay;
  await scheduler.tick();
  assert.deepEqual(turns, []);
  assert.equal(delay, 2000);
  priority = false;
  at += delay;
  await scheduler.tick();
  assert.deepEqual(turns, ['quiet']);
  assert.equal(at + delay, 30000);
  at += delay;
  for (let i = 0; i < 3; i++) await scheduler.tick();
  assert.deepEqual(turns.slice(1).sort(), ['farm', 'help', 'steal']);
  scheduler.stop();
});

function quietRanch() {
  const f = fixture();
  f.wallNow = f.time;
  f.quiet = true;
  f.realScene = true;
  f.fillMachine = true;
  f.gold(1000000);
  f.facilities[1].feed_machine = { feed_count: 0, status: 3 };
  return f;
}

test('静默期收产物、背包草不足整机、窝棚各自补栏都走实际确认，零购买、零好友操作', async () => {
  const f = quietRanch();
  f.grass(7);
  f.cubs.set('60001', 2);
  f.cubs.set('70001', 1);
  f.facilities.push(stockRoom('33', 2, 3));
  await setOnlyAutomation(f, { harvest: true, smartFeed: true, stockCoop: true, stockShed: true, buyMissingCubs: true,
    sellProducts: true, friendSteal: true, friendClean: true, produce: true, tasks: true, clean: true, mallGift: true });
  for (const lane of ['farm', 'steal', 'help']) assert.equal((await f.service.automate(lane)).data.deferred, true);
  assert.equal(f.calls.length, 0);
  const actions = [];
  for (let i = 0; i < 4; i++) {
    const result = await f.service.automate('quiet');
    assert.equal(result.data?.outcome, 'confirmed', JSON.stringify(result));
    actions.push(result.data.action);
    if (result.data.action === 'harvest') f.facilities[0].ranch.animals[0].can_harvest = false;
    f.advance(16000);
  }
  assert.deepEqual(actions.sort(), ['addGrass', 'harvest', 'place', 'place']);
  assert.equal(f.facilities[1].feed_machine.feed_count, 7);
  assert.equal(f.facilities[0].ranch.animal_count, 3);
  assert.equal(f.facilities[2].ranch.animal_count, 1);
  assert.equal((await f.service.automate('quiet')).data.skipped, true);
  assert.equal(f.writes, 4);
  assert.deepEqual([...new Set(f.calls)].sort(), ['AddFeed', 'AllCells', 'GetBag', 'HarvestRanch', 'PlaceAnimal', 'PlayerSceneLogin']);
  assert.equal(f.service.schedule().quietAt, Infinity);
});

test('静默期空库存不查商店，不买草或幼崽，静默结束允许原补购策略继续', async () => {
  const f = quietRanch();
  f.grass(0);
  await setOnlyAutomation(f, { stockCoop: true, smartFeed: true, buyMissingCubs: true });
  assert.equal((await f.service.automate('quiet')).data.skipped, true);
  assert.equal(f.writes, 0);
  assert.equal(f.calls.includes('ShopInfo'), false);
  assert.equal(f.service.schedule().quietAt, Infinity);
  f.quiet = false;
  f.advance(60000);
  await f.service.automate();
  assert.equal(f.calls.includes('ShopInfo'), true);
});

test('静默期按成熟时间和供草余量提前唤醒，普通生产和已到期的礼包不能抢占', async () => {
  const f = quietRanch();
  await setOnlyAutomation(f, { harvest: true, produce: true, smartFeed: true, smartFeedThreshold: 10, mallGift: true });
  Object.assign(f.facilities[0].ranch.animals[0], { can_harvest: false, mature_ready_at_ms: String(f.time() + 90000) });
  f.facilities[1].feed_machine = { feed_count: 20, status: 1, remaining_secs: '120' };
  assert.equal((await f.service.automate('quiet')).data.skipped, true);
  assert.equal(f.service.schedule().quietAt, f.time() + 60000);
  f.advance(60000);
  f.facilities[1].feed_machine.feed_count = 10;
  assert.equal((await f.service.automate('quiet')).data.action, 'addGrass');
  assert.equal(f.service.schedule().quietAt, f.time() + 30000);
  assert.equal(f.writes, 1);
});

test('静默期不处理其他开关，换号、取消授权和手动占用时不能写入', async () => {
  const f = quietRanch();
  await setOnlyAutomation(f, { produce: true, clean: true, sellProducts: true, tasks: true, mallGift: true, friendSteal: true });
  assert.equal((await f.service.automate('quiet')).data.skipped, true);
  assert.equal(f.calls.length, 0);
  for (const change of ['reconnect', 'pause', 'disable', 'manual']) {
    const r = quietRanch();
    await setOnlyAutomation(r, { smartFeed: true });
    if (change === 'manual') {
      assert.ok((await r.service.prepare('addGrass', { facilityId: '22', count: 5 })).ok);
    } else {
      let reads = 0;
      r.onRead = async method => {
        if (method !== 'GetBag' || ++reads !== 2) return;
        if (change === 'reconnect') r.reconnect(87);
        if (change === 'pause') r.allow(false);
        if (change === 'disable') await setOnlyAutomation(r, { enabled: false });
      };
    }
    await r.service.automate('quiet');
    assert.equal(r.writes, 0, change);
  }
});

test('静默期等待手动供草确认到期再补，不占用普通轮次', async () => {
  const f = quietRanch();
  await setOnlyAutomation(f, { smartFeed: true });
  const quote = await f.service.prepare('addGrass', { facilityId: '22', count: 5 });
  assert.equal(quote.ok, true);
  assert.equal(f.service.schedule().quietAt, f.time() + quote.data.validForMs);
  assert.equal((await f.service.automate('quiet')).data.skipped, true);
  assert.equal(f.writes, 0);
  f.advance(quote.data.validForMs + 1);
  assert.equal((await f.service.automate('quiet')).data.action, 'addGrass');
  assert.equal(f.writes, 1);
});

test('静默期收获超时只核对原单，不重复收取或顺带购买', async () => {
  const f = quietRanch();
  await setOnlyAutomation(f, { harvest: true, smartFeed: true, buyMissingCubs: true, stockCoop: true });
  f.timeout();
  const result = await f.service.automate('quiet');
  assert.equal(result.data.outcome, 'unknown');
  assert.equal(f.writes, 1);
  f.timeout(false);
  await f.service.automate('quiet');
  f.advance(120000);
  await f.service.automate('quiet');
  assert.equal(f.calls.filter(method => method === 'HarvestRanch').length, 1);
  assert.equal(f.calls.includes('ShopInfo'), false);
  assert.equal(f.writes, 1);
});

test('静默期多个幼崽均有库存时只从背包选择，保留数量和当日上限继续生效', async () => {
  const f = quietRanch();
  f.cubs.set('60001', 4);
  f.cubs.set('60002', 3);
  await setOnlyAutomation(f, { stockCoop: true, stockBudgetMode: 'manual', currencyDailyLimit: 100, cubDailyLimit: 1,
    cubReserve: 2, buyMissingCubs: true });
  const turn = await f.service.automate('quiet');
  assert.equal(turn.data?.action, 'place', JSON.stringify(turn));
  assert.equal(f.facilities[0].ranch.animal_count, 2);
  f.advance(30000);
  await f.service.automate('quiet');
  assert.equal(f.writes, 1);
  assert.equal(f.calls.includes('ShopInfo'), false);
});


function claimableTask(id) {
  return { id, task_type: 5, is_unlocked: true, total_progress: '1', progress: '1',
    rewards: [{ id: '1007', count: '1' }] };
}

for (const mode of ['complete', 'omitted', 'missing target', 'unclaimed', 'duplicate', 'read failed',
  'read unclaimed', 'read missing target', 'reward mismatch', 'read reward mismatch', 'read omitted rewards',
  'bag failed', 'connection', 'account', 'day']) {
  test(`牧场领取任务的回执核验：${mode}`, async () => {
    const f = fixture();
    f.realScene = true;
    f.tasks.push(claimableTask('81'), claimableTask('82'));
    const fresh = ['omitted', 'missing target', 'read failed', 'read unclaimed', 'read missing target', 'read reward mismatch', 'read omitted rewards',
      'bag failed', 'connection', 'account', 'day'].includes(mode);
    const confirmed = ['complete', 'omitted', 'missing target', 'read omitted rewards', 'bag failed'].includes(mode);
    f.claimTasks = ({ ids, do_shared }) => {
      assert.deepEqual(ids, ['81', '82']);
      assert.equal(do_shared, false);
      const claimed = f.tasks.map(task => ({ ...task, is_claimed: true }));
      f.tasks.splice(0, 2, ...claimed);
      const result = { items: [{ id: '1007', count: mode === 'reward mismatch' ? '1' : '2' }] };
      if (mode === 'complete' || mode === 'reward mismatch') result.task_info = { daily_tasks: claimed };
      if (mode === 'missing target') result.task_info = { daily_tasks: claimed.slice(0, 1) };
      if (mode === 'unclaimed') result.task_info = { daily_tasks: [{ ...claimed[0], is_claimed: false }] };
      if (mode === 'duplicate') result.task_info = { daily_tasks: [claimed[0], { ...claimed[0], is_claimed: false }] };
      f.onRead = method => {
        if (method === 'GetBag' && mode === 'bag failed') throw new Error('synthetic GetBag failure');
        if (method !== 'TaskInfo') return;
        if (mode === 'read failed') throw new Error('synthetic TaskInfo failure');
        if (mode === 'read unclaimed') f.tasks[1].is_claimed = false;
        if (mode === 'read missing target') f.tasks.pop();
        if (mode === 'read reward mismatch') f.tasks[1].rewards = [{ id: '1007', count: '2' }];
        if (mode === 'read omitted rewards') delete f.tasks[1].rewards;
        if (mode === 'connection') f.reconnect();
        if (mode === 'account') f.reconnect(43);
        if (mode === 'day') f.advance(86400000);
      };
      return result;
    };
    const quote = await f.service.prepare('claimTasks', { all: true });
    assert.ok(quote.ok, quote.error);
    const result = await f.service.execute(quote.data.id);
    assert.equal(result.data?.outcome, confirmed ? 'confirmed' : 'unknown', result.error);
    assert.equal(result.data?.completed, confirmed ? 2 : 0);
    if (confirmed) {
      assert.equal(result.data.rewards[0].count, '2');
      if (mode === 'bag failed') assert.equal(result.data.refreshRequired, true);
      else assert.deepEqual(result.data.snapshot.tasks.map(row => row.claimed), [true, true]);
    } else assert.equal(result.data?.rewards?.length || 0, 0);
    const after = f.calls.slice(f.calls.indexOf('BatchClaimTaskReward') + 1);
    assert.equal(after.filter(method => method === 'TaskInfo').length, fresh ? 1 : 0);
    assert.ok(after.filter(method => method !== 'PlayerSceneLogin').length <= 2);
    // A retired connection cannot be used even to restore the scene.
    if (mode === 'connection' || mode === 'account') assert.deepEqual(after, ['TaskInfo']);
    else assert.equal(after.at(-1), 'PlayerSceneLogin');
    await f.make().execute(quote.data.id);
    assert.equal(f.writes, 1);
  });
}

test('牧场自动领取跳过同账号待核任务，重开后可领另一条且不重发已领目标', async () => {
  const f = fixture();
  f.realScene = true;
  await setOnlyAutomation(f, { tasks: true });
  f.tasks.push(claimableTask('81'));
  const batches = [];
  f.claimTasks = ({ ids }) => {
    batches.push(ids);
    if (ids.includes('81')) return { items: [{ id: '1007', count: '1' }] };
    f.tasks[1].is_claimed = true;
    return { items: [{ id: '1007', count: '1' }] };
  };
  const first = await f.service.automate();
  assert.equal(first.data?.outcome, 'unknown');
  f.tasks.push(claimableTask('82'));
  f.service = f.make();
  for (let i = 0; i < 6 && f.writes < 2; i++) {
    f.advance(61000);
    await f.service.automate();
  }
  assert.deepEqual(batches, [['81'], ['82']]);
  f.advance(61000);
  await f.service.automate();
  assert.equal(f.writes, 2);
});


test('牧场手动领取未知时保留每日和成长目标，重连同日不重放，次日只恢复每日任务', async () => {
  const f = fixture();
  f.realScene = true;
  f.tasks.push(claimableTask('81'), { ...claimableTask('82'), task_type: 4 });
  const batches = [];
  f.claimTasks = ({ ids }) => {
    batches.push(ids);
    if (batches.length === 1) return { items: [{ id: '1007', count: '2' }] };
    f.tasks[0].is_claimed = true;
    return { items: [{ id: '1007', count: '1' }] };
  };
  const quote = await f.service.prepare('claimTasks', { taskIds: ['81', '82'] });
  assert.ok(quote.ok, quote.error);
  assert.equal((await f.service.execute(quote.data.id)).data.outcome, 'unknown');
  f.reconnect();
  f.service = f.make();
  await setOnlyAutomation(f, { tasks: true });
  for (let i = 0; i < 3; i++) {
    f.advance(61000);
    await f.service.automate();
  }
  assert.equal(f.writes, 1);
  assert.equal((await f.service.execute(quote.data.id)).data.replayed, true);
  const holds = () => Object.values(JSON.parse(fs.readFileSync(f.file)).autoOperationHolds).flatMap(hold => hold.keys).sort();
  assert.deepEqual(holds(), ['81', '82']);
  assert.ok((await f.service.prepare('harvest', { all: true })).ok);
  f.advance(86400000);
  for (let i = 0; i < 3 && f.writes < 2; i++) {
    f.advance(61000);
    await f.service.automate();
  }
  assert.deepEqual(batches, [['81', '82'], ['81']]);
  assert.deepEqual(holds(), ['82']);
});

test('牧场待核任务已有目标防重时，静默继续收获、背包供草和补栏', async () => {
  const f = quietRanch();
  f.quiet = false;
  f.grass(7);
  f.cubs.set('60001', 1);
  f.tasks.push(claimableTask('81'));
  f.claimTasks = () => ({ items: [{ id: '1007', count: '1' }] });
  await setOnlyAutomation(f, { tasks: true, harvest: true, smartFeed: true, stockCoop: true });
  const quote = await f.service.prepare('claimTasks', { taskIds: ['81'] });
  assert.equal((await f.service.execute(quote.data.id)).data.outcome, 'unknown');

  f.quiet = true;
  f.service = f.make();
  f.calls.length = 0;
  assert.ok(Number.isFinite(f.service.schedule().quietAt));
  const actions = [];
  for (let turn = 0; turn < 3; turn++) {
    const result = await f.service.automate('quiet');
    assert.equal(result.data?.outcome, 'confirmed', result.error);
    actions.push(result.data.action);
    if (result.data.action === 'harvest') f.facilities[0].ranch.animals[0].can_harvest = false;
    f.advance(16000);
  }
  assert.deepEqual(actions.sort(), ['addGrass', 'harvest', 'place']);
  assert.deepEqual([...new Set(f.calls)].sort(), ['AddFeed', 'AllCells', 'GetBag', 'HarvestRanch', 'PlaceAnimal', 'PlayerSceneLogin']);
  assert.equal((await f.service.execute(quote.data.id)).data.replayed, true);
  assert.equal(f.writes, 4);
});
