'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./fixtures/travel-party');

const cup = 70110001;
const pan = 70110003;

for (const smartToyId of [0, cup, 'auto']) {
  test(`personal smart toy preference ${smartToyId} reaches the actual departure independently of ordinary settings`, async t => {
    const f = setup(t);
    f.data.inventory.push({ id: pan, count: 2 });
    await f.configure({ smart: true, smartCount: 2, smartToyId, toyId: pan, count: 1 });
    f.api = f.make();
    const { policy, revision } = await f.api.panel();
    assert.equal(policy.toyId, pan);
    assert.equal(policy.smartToyId, smartToyId);
    delete policy.smartToyId; // older client
    await f.api.configure({ policy, revision });
    const { travel: { plan } } = await f.api.panel();
    if (smartToyId === 'auto') assert.ok([cup, pan].includes(plan.toyId));
    else assert.equal(plan.toyId, smartToyId);
    await f.tick();
    assert.deepEqual(f.writes.map(row => row.method), ['PlaceItem']);
    const payload = f.writes[0].input;
    assert.equal(payload.food.count, 2);
    if (plan.toyId) assert.deepEqual(payload.toy, { id: plan.toyId, count: 1 });
    else assert.ok(!Object.hasOwn(payload, 'toy'));
  });
}

test('an unavailable requested toy stops a personal trip before spending and never blocks an eligible guest', async t => {
  const f = setup(t);
  f.data.inventory[0].count = 0;
  f.data.supplies = [{ food: 8010011, goods: 30001, price: 10000, unlocked: 1 }];
  await f.configure({ smart: true, smartToyId: pan });
  assert.match((await f.tick()).travel.plan.reason, /小铜锅/);
  assert.deepEqual(f.writes, []);
  await f.configure({ autoJoin: true });
  f.now += 60;
  await f.tick();
  assert.deepEqual(f.writes.map(row => row.method), ['PlaceItem']);
  assert.ok(f.writes[0].input.host);
  assert.ok(!Object.hasOwn(f.writes[0].input, 'toy') && !Object.hasOwn(f.writes[0].input, 'food'));
});

test('unknown smart toy choices are rejected and ordinary departure retains its own toy', async t => {
  const f = setup(t);
  for (const smartToyId of [-1, null, true, String(cup), 12345])
    await assert.rejects(f.configure({ smartToyId }), /请检查自动游历/);
  await f.configure({ smart: false, autoDepart: true, toyId: cup, smartToyId: pan });
  await f.tick();
  assert.deepEqual(f.writes[0].input.toy, { id: cup, count: 1 });
});

for (const [name, policy, ready] of [
  ['missing personal toy', { smartToyId: pan }, false],
  ['insufficient personal portions', { smartCount: 4 }, false],
  ['complete personal luggage', { smartCount: 3, smartToyId: cup }, true],
]) {
  test(`guard rotation for a personal departure checks the same luggage as dispatch: ${name}`, async t => {
    const f = setup(t);
    f.GetDogInfo = { current: 90001, capacity: 100, protection: 80,
      dogs: [{ id: 90001, owned: 1 }, { id: 90003, owned: 1 }] };
    await f.configure({ smart: true, dailyGold: 0, rotateGuard: true, dogPriority: [90001], ...policy });
    assert.equal((await f.api.panel()).travel.plan.action === 'guard', ready);
    f.onWrite = () => { f.GetDogInfo.current = 90003; return f.GetDogInfo; };
    await f.tick();
    assert.deepEqual(f.writes.map(row => row.method), ready ? ['DeployDog'] : []);
  });
}
