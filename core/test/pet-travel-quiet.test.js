'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const { setup } = require('./fixtures/travel-party');

const departure = { smart: true, smartCount: 3, quietTravel: true, dailyGold: 10000, buyFoodIds: [8010011] };
const rotation = { rotateGuard: true, guardPriority: [90003], quietGuard: true };
const approved = { acceptQuietGuard: true, acceptQuietGold: true };

function home(t) {
  const f = setup(t);
  f.GetDogInfo = { current: 90001, capacity: 3600, protection: 1500, dogs: [{ id: 90001, owned: 1 }, { id: 90003, owned: 1 }] };
  f.data.inventory = [{ id: 8010011, count: 1 }];
  f.data.supplies = [{ food: 8010011, goods: 30001, unlocked: true, price: 5000, limit: 3, bought: 1 }];
  f.quiet = true;
  f.run = () => f.make().tick(() => f.valid, { quietTrip: true });
  f.save = async (changes, approvals = approved) => {
    const { revision, policy } = await f.api.panel();
    return f.api.configure({ revision, policy: { ...policy, ...changes }, acceptSocial: true, acceptGold: true, ...approvals });
  };
  return f;
}

test('静默换岗和补购分别确认，旧记录、旧客户端和已撤销条件不保留隐式授权', async t => {
  const f = home(t);
  await f.configure({ ...departure, rotateGuard: true, guardPriority: [90003] });
  const legacy = f.record();
  delete legacy.policy.quietGuard;
  delete legacy.policy.quietBuy;
  fs.writeFileSync(f.file(), JSON.stringify(legacy));
  const { policy } = await f.make().panel();
  assert.equal(policy.quietGuard, false);
  assert.equal(policy.quietBuy, false);
  assert.equal(policy.smart, true);
  await f.run();
  assert.deepEqual(f.writes, []);
  await assert.rejects(f.save({ quietGuard: true, quietBuy: true }, { acceptQuietGold: true }), /静默.*换岗/);
  await assert.rejects(f.save({ quietGuard: true, quietBuy: true }, { acceptQuietGuard: true }), /静默.*补购/);
  await assert.rejects(f.save({ quietBuy: 'true' }), /请检查/);
  await f.save({ quietGuard: true, quietBuy: true });
  await assert.rejects(f.save({ dailyGold: 11000 }, {}), /静默.*补购/);
  await assert.rejects(f.save({ buyFoodIds: [8010011, 8010021] }, {}), /静默.*补购/);
  const stopped = await f.save({ quietTravel: false }, {});
  assert.equal(stopped.policy.quietGuard, false);
  assert.equal(stopped.policy.quietBuy, false);
  await f.save({ quietTravel: true }, {});
  await f.run();
  assert.deepEqual(f.writes, []);
  await f.save({ quietGuard: true, quietBuy: true });
  const old = await f.save({ quietGuard: undefined, quietBuy: undefined }, {});
  assert.equal(old.policy.quietGuard, false);
  assert.equal(old.policy.quietBuy, false);
});

test('静默时只交接给已核实的接班犬，补购本趟缺量后复核库存再出发', async t => {
  const f = home(t);
  await f.save({ ...departure, ...rotation, quietBuy: true, autoInvite: true, autoJoin: true, autoGive: true });
  f.calls.length = 0;
  f.onWrite = (method, input) => {
    if (method === 'DeployDog') {
      f.GetDogInfo.current = input.dog;
      return {};
    }
    f.data.inventory[0].count += input.quantity;
    return { received: [{ id: 8010011, count: 2 }], paid: [{ id: 1001, count: 10000 }] };
  };
  await f.run();
  assert.deepEqual(f.writes.map(w => [w.method, w.input]), [['DeployDog', { dog: 90003 }]]);
  assert.equal(f.record().spent, 0);
  f.now += 5;
  await f.run();
  assert.deepEqual(f.writes.map(w => [w.method, w.input]).slice(1), [['BuyGoods', { goods: 30001, quantity: 2 }]]);
  assert.equal(f.record().confirmedGold, 10000);
  f.now += 5;
  f.onWrite = null;
  await f.run();
  assert.deepEqual(f.writes.map(w => w.method), ['DeployDog', 'BuyGoods', 'PlaceItem']);
  assert.equal(f.writes[2].input.dog, 90001);
  assert.equal(f.writes[2].input.food.count, 3);
  assert.equal(f.writes[2].input.host, undefined);
  assert(f.calls.every(name => ['GetTravelInfo', 'GetDogInfo', 'DeployDog', 'BuyGoods', 'PlaceItem'].includes(name)));
  assert.equal(f.record().spent, 10000);
});

test('静默和日间托管共享同一日的实际补给支出，重启后也不重复扣费', async t => {
  for (const startQuiet of [true, false]) {
    const f = home(t);
    await f.save({ ...departure, quietBuy: true });
    f.quiet = startQuiet;
    const step = () => f.quiet ? f.run() : f.tick();
    f.onWrite = () => {
      f.data.inventory[0].count += 2;
      return { received: [{ id: 8010011, count: 2 }], paid: [{ id: 1001, count: 10000 }] };
    };
    await step();
    assert.equal(f.record().confirmedGold, 10000);
    f.quiet = !startQuiet;
    f.now += 120;
    f.data.inventory[0].count = 1;
    assert.match((await f.make().panel()).travel.plan.reason, /额度不足/);
    await step();
    assert.deepEqual(f.writes.map(w => w.method), ['BuyGoods']);
  }
});

test('静默补购沿用原开关、名单和预算，有库存时即使同意更优路线也不花钱', async t => {
  for (const change of [{ smart: false }, { dailyGold: 0 }, { dailyGold: 9999 }, { buyFoodIds: [] },
    { buyFoodIds: [8010021] }, { quietTravel: false }, { quietBuy: false }]) {
    const f = home(t);
    await f.save({ ...departure, quietBuy: true, ...change });
    await f.run();
    assert.deepEqual(f.writes, [], JSON.stringify(change));
    assert.equal(f.record().spent, 0);
  }
  const f = home(t);
  f.data.inventory.push({ id: 8010021, count: 3 });
  await f.save({ ...departure, quietBuy: true, buyForBetterRoute: true }, { acceptBetterRouteGold: true, acceptQuietGold: true });
  await f.run();
  assert.deepEqual(f.writes.map(w => w.method), ['PlaceItem']);
  assert.equal(f.writes[0].input.food.id, 8010021);
});

test('静默写入前重新检查任务、连接、时段及换岗或补购条件', async t => {
  for (const guard of [false, true]) {
    for (const mode of ['account', 'pause', 'quietEnded', 'changed', 'regularTick']) {
      const f = home(t);
      await f.save({ ...departure, ...(guard ? rotation : { quietBuy: true }) });
      let reads = 0;
      f.onRead = method => {
        if (method !== 'GetTravelInfo' || ++reads !== 2) return;
        if (mode === 'account') f.socket = {};
        if (mode === 'pause') f.valid = false;
        if (mode === 'quietEnded') f.quiet = false;
        if (mode === 'changed' && guard) f.GetDogInfo.dogs.pop();
        if (mode === 'changed' && !guard) f.data.supplies[0].price--;
      };
      if (mode === 'account' || mode === 'pause') await assert.rejects(f.run(), { code: 'COMMERCE_OWNER' });
      else if (mode === 'regularTick') await f.tick();
      else await f.run();
      assert.deepEqual(f.writes, [], mode);
      assert.equal(f.record().spent, 0, mode);
    }
  }
});

test('仅静默收信不能换岗，静默自动出发不允许撤岗', async t => {
  for (const mode of ['claim', 'unavailable', 'travelFirst', 'fixed']) {
    const f = home(t);
    f.data.inventory[0].count = 3;
    if (mode === 'unavailable') f.GetDogInfo.dogs.pop();
    await f.save({ ...rotation, quietTravel: true, autoClaim: true, autoDepart: mode !== 'claim', dogId: 90001,
      ...(mode === 'travelFirst' && { guardPriority: [90001], travelFirst: true }) }, { ...approved, acceptGuardGap: true });
    f.onWrite = (_method, { dog }) => {
      f.GetDogInfo.current = dog;
      return {};
    };
    await f.run();
    assert.deepEqual(f.writes.map(w => w.method), mode === 'fixed' ? ['DeployDog'] : [], mode);
  }
});

test('静默执行中另一个进程撤销设置或更新支出时保留新记录，不提交过期计划', async t => {
  for (const mode of ['guard', 'buy', 'spent', 'deleted']) {
    const f = home(t);
    await f.save({ ...departure, ...(mode === 'guard' ? rotation : { quietBuy: true }) });
    let reads = 0;
    let replacement;
    f.onRead = method => {
      if (method !== 'GetTravelInfo' || ++reads !== 2) return;
      if (mode === 'deleted') return fs.unlinkSync(f.file());
      replacement = f.record();
      if (mode === 'spent') replacement.spent = replacement.confirmedGold = 10000;
      else {
        replacement.policy[mode === 'guard' ? 'quietGuard' : 'quietBuy'] = false;
        replacement.revision++;
      }
      fs.writeFileSync(f.file(), JSON.stringify(replacement));
    };
    await assert.rejects(f.run(), { code: 'COMMERCE_OWNER' });
    assert.deepEqual(f.writes, [], mode);
    if (mode === 'deleted') assert.equal(fs.existsSync(f.file()), false);
    else assert.deepEqual(f.record(), replacement);
    f.onRead = null;
    await f.run();
    assert.deepEqual(f.writes, [], mode);
  }
});

test('临近跨日或有未决付款时不下单，不向其他账号继承静默授权', async t => {
  const f = home(t);
  f.now = Date.parse('2026-12-12T15:59:45Z') / 1000;
  await f.save({ ...departure, quietBuy: true });
  await f.run();
  assert.deepEqual(f.writes, []);
  f.now += 30;
  f.owner = 'other';
  f.socket = {};
  f.calls.length = 0;
  await f.run();
  assert.deepEqual(f.calls, []);
  f.owner = 'one';
  f.socket = {};
  f.onWrite = () => { throw new Error('timeout'); };
  await f.run();
  assert.equal(f.record().spent, 10000);
  assert(f.record().holds.buy);
  f.now += 30;
  await f.run();
  assert.deepEqual(f.writes.map(w => w.method), ['BuyGoods']);
  assert.equal(f.record().spent, 10000);
});

const paidFood = (cost = 10000) => ({ received: [{ id: 8010011, count: 2 }], paid: [{ id: 1001, count: cost }] });
const quietStock = { ...departure, dailyGold: 20000, quietBuy: true };

test('补购回执与订单冲突时到货只恢复库存使用，重启和切换时段不会恢复当天购买', async t => {
  for (const reply of [paidFood(17000), paidFood(5000), { ...paidFood(), paid: [{ id: 1002, count: 10000 }] },
    { ...paidFood(), received: [{ id: 8010021, count: 2 }] }, { ...paidFood(), received: [{ id: 8010011, count: 1 }] },
    { ...paidFood(), paid: [...paidFood().paid, {}] }]) {
    const f = home(t);
    await f.save(quietStock);
    f.onWrite = () => {
      f.data.inventory[0].count += 2;
      return reply;
    };
    const bought = await f.run();
    assert.equal(bought.failed, true);
    assert.match(bought.message, /回执.*不符/);
    assert.equal(bought.travel.awaitingSupply, false);
    assert.equal(bought.confirmedGold, 0);
    assert.equal(bought.travel.canBuy, false);
    assert.ok(!f.record().pendingEvents?.some(e => e.action === 'travel_buy'));
    f.now += 60;
    f.quiet = false;
    await f.save({ dailyGold: 30000 });
    const check = await f.make().panel();
    assert.equal(check.goldConflict, true);
    assert.equal(check.goldLocked, true);
    assert.equal(check.travel.plan.action, 'start');
    f.data.inventory[0].count = 1;
    await f.make().tick(() => true);
    await assert.rejects(f.action({ action: 'buy', foodId: 8010011, count: 2, cost: 10000 }), /回执.*不符/);
    const manual = await f.make().panel();
    assert.equal(manual.goldConflict, true);
    assert.equal(manual.spent, 10000);
    await f.make().tick(() => true);
    assert.deepEqual(f.writes.map(w => w.method), ['BuyGoods']);
    f.now += 86400;
    f.quiet = true;
    f.onWrite = () => paidFood();
    await f.run();
    assert.deepEqual(f.writes.map(w => w.method), ['BuyGoods', 'BuyGoods']);
    const next = await f.make().panel();
    assert.equal(next.goldConflict, false);
    assert.equal(next.confirmedGold, 10000);
  }
});

test('旧日订单跨零点收到不符回执，按收到当天暂停，次日仍待到货才可再买', async t => {
  const f = home(t);
  f.now = Date.parse('2026-12-12T15:59:00Z') / 1000;
  await f.save(quietStock);
  f.onWrite = () => {
    f.now += 65;
    return paidFood(17000);
  };
  const value = await f.run();
  assert.equal(value.failed, true);
  f.now += 180;
  const active = await f.make().panel();
  assert.equal(active.goldDay, '2026-12-13');
  assert.equal(active.goldConflict, true);
  assert.equal(active.travel.awaitingSupply, true);
  await f.run();
  f.now += 86400;
  const next = await f.make().panel();
  assert.equal(next.goldConflict, false);
  assert.equal(next.travel.awaitingSupply, true);
  assert.equal(next.travel.canBuy, false);
  await f.run();
  assert.equal(f.writes.length, 1);
  f.data.inventory[0].count += 2;
  assert.equal((await f.make().panel()).travel.canBuy, true);
});

test('无补购回执时保留原预占，正常订单按回执计费，二者均不能冒充矛盾回执', async t => {
  for (const reply of [null, {}, { paid: [], received: [] }, { received: paidFood().received }, paidFood()]) {
    const f = home(t);
    await f.save(quietStock);
    f.onWrite = () => {
      if (reply === null) throw new Error('timeout');
      return reply;
    };
    await f.run();
    const after = await f.make().panel();
    assert.equal(after.goldConflict, false);
    assert.equal(after.spent, 10000);
    assert.equal(after.confirmedGold, reply?.paid?.length ? 10000 : 0);
    assert.equal(after.travel.awaitingSupply, true);
    f.now += 120;
    await f.run();
    assert.equal(f.writes.length, 1);
    f.data.inventory[0].count += 2;
    const arrived = await f.make().panel();
    assert.equal(arrived.travel.awaitingSupply, false);
    assert.equal(arrived.confirmedGold, after.confirmedGold);
    assert.equal(arrived.spent, 10000);
  }
});

test('自动订单错币且复查中断，费用暂停仅归当前账号，切回后保留，到账可出发', async t => {
  const f = home(t);
  await f.save(quietStock);
  f.onWrite = () => {
    f.onRead = () => { throw new Error('timeout'); };
    return { ...paidFood(), paid: [{ id: 1002, count: 10000 }] };
  };
  const bought = await f.run();
  assert.equal(bought.goldConflict, true);
  assert.equal(bought.failed, true);
  assert.equal(bought.spent, 10000);
  f.onRead = f.onWrite = null;
  f.owner = 'other';
  f.socket = {};
  assert.equal((await f.make().panel()).goldLocked, false);
  f.owner = 'one';
  f.socket = {};
  f.data.inventory[0].count = 3;
  const check = await f.make().panel();
  assert.equal(check.goldLocked, true);
  assert.equal(check.travel.awaitingSupply, false);
  await f.run();
  assert.deepEqual(f.writes.map(w => w.method), ['BuyGoods', 'PlaceItem']);
});
