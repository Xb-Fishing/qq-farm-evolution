'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { setup } = require('./fixtures/travel-party');
const { fingerprint } = require('../src/services/feature-journal');
const write = (f, r) => fs.writeFileSync(f.file(), JSON.stringify(r));
const backups = f => fs.readdirSync(path.dirname(f.file())).filter(name => name.endsWith('.bak'));

test('游历升级自动转换旧食物、宠物、旧日记数值，保留余额、授权及订单，备份一次', async t => {
  const f = setup(t);
  const prior = await f.configure({ autoClaim: true });
  const r = f.record();
  const revision = r.revision;
  r.spent = '45000';
  r.confirmedGold = '10000';
  r.legacyGold = '30000';
  r.policy.foodPriority = ['8010014', 8010014, '8010011', 0];
  r.policy.buyFoodIds = ['8010011', 8010011, 8010014, 0];
  r.policy.dogPriority = ['90001', 90001];
  r.holds.buy = { food: 8010011, count: 1, before: 50, at: f.now, cost: 5000, source: 'auto' };
  r.replenishment = { food: 8010011, before: 50, at: f.now, count: 1, automatic: true };
  const old = { at: String(f.now - 12), ref: 'a'.repeat(64), kind: 'letter', rewards: [{ id: '1001', count: '12' }] };
  r.history = [old, old, { invalid: true }];
  write(f, r);
  const p = await f.make().panel();
  assert.equal(p.policy.autoClaim, true);
  assert.deepEqual(p.policy.foodPriority, [8010014, 8010011]);
  assert.deepEqual(p.policy.buyFoodIds, [8010011]);
  assert.deepEqual(p.policy.dogPriority, [90001]);
  assert.equal(p.travel.canBuy, false);
  assert.deepEqual([p.spent, p.legacyGold, p.confirmedGold], [45000, 30000, 10000]);
  const saved = f.record();
  assert.equal(saved.history.length, 1);
  assert.equal(saved.history[0].rewards[0].id, 1001);
  assert.equal(saved.revision, revision + 1);
  assert.equal(saved.holds.buy.checks, 0);
  assert.deepEqual(saved.replenishment, r.replenishment);
  assert.equal(backups(f).length, 1);
  const archive = path.join(path.dirname(f.file()), backups(f)[0]);
  assert.deepEqual(JSON.parse(fs.readFileSync(archive, 'utf8')), r);
  if (process.platform !== 'win32') assert.equal(fs.statSync(archive).mode & 0o077, 0);
  await f.make().panel();
  await assert.rejects(async () => f.api.configure({ revision: prior.revision, policy: p.policy }), /已变化/);
  assert.equal(f.record().revision, revision + 1);
  assert.equal(backups(f).length, 1);
  assert.equal(f.writes.length, 0);
});

test('重启后自动巡查可处理旧设置，空名单、不可买食物、损坏的名单不会放开购买', async t => {
  for (const list of [null, [8010014], [], {}, '8010011']) {
    const f = setup(t);
    await f.configure({ smart: true, dailyGold: 100000 });
    const r = f.record();
    r.policy.dailyGold = '100000';
    r.policy.buyFoodIds = list;
    write(f, r);
    f.data.inventory = [];
    f.data.supplies = [{ food: 8010011, goods: 30001, unlocked: true, price: 5000, limit: 3, bought: 1 }];
    await f.make().tick(() => true);
    const state = await f.make().panel();
    assert.deepEqual(state.policy.buyFoodIds, []);
    assert.equal(state.policy.dailyGold, 100000);
    assert.equal(f.writes.filter(w => w.method === 'BuyTravelItem' || w.method.startsWith('Buy')).length, 0);
  }
});

test('账号不符、核心记录缺失、金额矛盾、未能识别的在途操作和备份冲突不改原件', async t => {
  for (const variant of ['owner', 'version', 'holds', 'amount', 'unknown', 'backup', 'offline']) {
    const f = setup(t);
    await f.configure({ autoClaim: true });
    const r = f.record();
    r.policy.buyFoodIds = null;
    if (variant === 'owner') r.owner = 'someone-else';
    if (variant === 'version') r.version++;
    if (variant === 'holds') delete r.holds;
    if (variant === 'amount') r.confirmedGold = 100;
    if (variant === 'unknown') r.holds.unknown = { at: f.now, checks: 0 };
    if (variant === 'offline') f.valid = false;
    if (variant === 'backup') fs.writeFileSync(f.file() + '.' + fingerprint(r).slice(0, 16) + '.bak', '{}');
    write(f, r);
    f.calls.length = 0;
    await assert.rejects(async () => f.make().panel(), /记录格式错误|原操作记录备份|连接或运行状态变化/);
    assert.deepEqual(f.record(), r);
    assert.equal(f.calls.length, 0);
    assert.equal(f.writes.length, 0);
  }
});
