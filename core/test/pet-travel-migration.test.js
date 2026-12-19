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

test('同账号旧版文本修订号、换岗和同游冷却自动转换，核单时不向服务器重发', async t => {
  const f = setup(t);
  const last = await f.configure({});
  const r = f.record();
  const key = 'a'.repeat(64);
  Object.assign(r, { version: '1', revision: String(r.revision), guardUntil: String(f.now + 60),
    guardChange: { at: String(f.now), seconds: '3600', to: '90003', from: '90001', release: false },
    joinRejections: { [key]: String(f.now + 600) } });
  r.cards.holds.unlock = { key: 'unlockCard', scope: 'unlock', at: String(f.now), checks: 0, id: 1 };
  r.holds.buy = { food: 8010011, before: 5, count: 1, at: f.now, checks: 0, source: 'auto', cost: 10000 };
  r.spent = 10000;
  write(f, r);
  for (let i = 0; i < 3; i++) {
    const p = await f.make().panel();
    assert.equal(p.travel.canBuy, false);
    assert.equal(p.spent, 10000);
    assert.equal(p.confirmedGold, 0);
    assert.equal(f.record().revision, Number(r.revision) + 1);
  }
  assert.deepEqual(f.record().holds.buy, r.holds.buy);
  assert.equal(f.record().guardUntil, f.now + 60);
  assert.equal(f.record().joinRejections[key], f.now + 600);
  assert.equal(f.record().cards.holds.unlock.checkAt, f.now + 30);
  assert.equal(f.record().cards.holds.unlock.at, f.now);
  assert.equal(backups(f).length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(path.dirname(f.file()), backups(f)[0]))), r);
  await assert.rejects(async () => f.make().configure(last), /已变化/);
  assert.equal(f.writes.length, 0);
});

test('缺少指定宠物、背包选项失效或名单异常时只暂停设置，保留预算历史和原订单', async t => {
  for (const fault of ['dogId', 'count', 'toyId', 'foodId', 'dailyGold', 'joinList', 'policy', 'flag']) {
    const f = setup(t);
    await f.configure({ smart: true, autoJoin: true, dailyGold: 120000, rotateGuard: true, dailyFragments: 12 });
    const r = f.record();
    if (fault === 'policy') delete r.policy;
    else if (fault === 'flag') r.policy.autoClaim = 'true';
    else if (fault === 'joinList') r.policy.joinList = ['invalid'];
    else if (fault === 'dogId') delete r.policy.dogId;
    else r.policy[fault] = -1;
    r.spent = 45000;
    r.confirmedGold = 10000;
    r.cards.spent = 5;
    r.finished.album = [1, 2];
    r.blocked.start = { until: f.now + 60 };
    r.holds.start = { at: f.now, checks: 0, dog: 90001, food: 8010011, source: 'auto' };
    write(f, r);
    const p = await f.make().panel();
    assert.equal(p.policyRecovered, true, fault);
    assert.equal(p.travel.canStart, false);
    assert.deepEqual([p.spent, p.confirmedGold, p.fragmentsSpent], [45000, 10000, 5]);
    assert.deepEqual([p.policy.smart, p.policy.autoJoin, p.policy.autoDepart, p.policy.rotateGuard], [false, false, false, false]);
    assert.deepEqual([p.policy.dailyGold, p.policy.dailyFragments, p.policy.buyFoodIds, p.policy.joinList], [0, 0, [], []]);
    await f.make().tick(() => true);
    assert.deepEqual(f.record().holds, r.holds);
    assert.deepEqual(f.record().finished, r.finished);
    assert.deepEqual(f.record().blocked, r.blocked);
    assert.equal(backups(f).length, 1);
    assert.equal(f.writes.length, 0);
    const now = await f.make().panel();
    await assert.rejects(async () => f.make().configure({ revision: now.revision, policy: { ...now.policy, smart: true, dailyGold: 1000 } }), /确认/);
    assert.equal((await f.make().panel()).policyRecovered, true);
    await f.configure({ autoClaim: true });
    assert.equal((await f.make().panel()).policyRecovered, false);
  }
});

test('不能无损还原的记录按受影响的功能分类，拒绝写入且不触发 RPC', async t => {
  for (const [section, breakRecord] of [
    ['OWNER', r => r.owner = 'other-owner'], ['FORMAT', r => r.version = 2],
    ['REVISION', r => r.revision = '08'], ['ORDERS', r => r.holds.unknown = { at: 1, checks: 0 }],
    ['GOLD', r => r.confirmedGold = r.spent + 1], ['GUARD', r => r.guardChange = { to: 90001 }],
    ['CONTACTS', r => r.joinRejections = { invalid: 1 }], ['POSTCARDS', r => delete r.cards.holds],
    ['REWARDS', r => delete r.finished.album],
    ['GOLD', r => { r.spent = 1; r.day = '2026-02-30'; }],
    ['POSTCARDS', r => { r.cards.spent = 1; delete r.cards.day; }],
  ]) {
    const f = setup(t);
    await f.configure({});
    const r = f.record();
    breakRecord(r);
    write(f, r);
    f.calls.length = 0;
    for (const call of [() => f.make().panel(), () => f.make().action({}), f.tick]) {
      await assert.rejects(async () => call(), { code: 'FEATURE_JOURNAL_INVALID', section });
    }
    assert.deepEqual(f.record(), r);
    assert.equal(backups(f).length, 0);
    assert.equal(f.calls.length, 0);
  }
});

test('游历诊断跨进程只接受列出的类别，不带出原始字段或账号', () => {
  const { collectTravelErrorMeta, normalizeOperationErrorMeta, travelPanelError } = require('../src/services/operation-error-meta');
  const code = 'FEATURE_JOURNAL_INVALID';
  for (const section of ['HISTORY', 'GUARD', 'OWNER', 'GOLD', 'CONTACTS', 'FORMAT', 'ORDERS', 'REWARDS', 'POSTCARDS', 'REVISION', 'POLICY']) {
    const meta = collectTravelErrorMeta('getPetTravel', { code, section, message: 'private value' });
    assert.deepEqual(meta, { travelCode: code + '/' + section });
    assert.deepEqual(normalizeOperationErrorMeta(meta), meta);
    const reply = travelPanelError(meta.travelCode);
    assert.equal(reply.code, code);
    assert.equal(reply.status, 503);
    assert.ok(reply.message.includes(meta.travelCode));
    assert.doesNotMatch(reply.message, /private value/);
  }
  for (const section of ['toString', '__proto__', '../owner', 'GOLD/extra', 'file.json', ['GUARD'], '']) {
    assert.deepEqual(collectTravelErrorMeta('getPetTravel', { code, section }), { travelCode: code });
    if (typeof section === 'string') assert.equal(normalizeOperationErrorMeta({ travelCode: code + '/' + section }), null);
  }
  assert.equal(normalizeOperationErrorMeta({ travelCode: code + '/GOLD', private: true }), null);
});

test('写入前校验实际 JSON，拦住失效声明，发出后若回执不合规仍保留原声明', async t => {
  const { createFeatureJournal } = require('../src/services/feature-journal');
  const f = setup(t);
  const calls = [];
  const run = createFeatureJournal('travel', {
    dir: path.dirname(path.dirname(f.file())), rpc: async method => calls.push(method),
    ownership: () => ({ account: f.owner, valid: () => true }),
  });
  const schema = {
    initial: () => ({ hold: null }), active: () => true,
    validate: r => r.hold === null || Number.isSafeInteger(r.hold?.at),
    diagnose: () => 'ORDERS',
  };
  await assert.rejects(run(schema, async ctx => {
    ctx.record.hold = { at: 1, toJSON() { return {}; } };
    await ctx.write('PlaceItem');
  }), { code: 'FEATURE_JOURNAL_INVALID', section: 'ORDERS' });
  assert.equal(fs.existsSync(f.file()), false);
  assert.deepEqual(calls, []);
  await assert.rejects(run(schema, async ctx => {
    ctx.record.hold = { at: 2 };
    await ctx.write('PlaceItem');
    ctx.record.hold = { at: undefined };
    ctx.save();
  }), { code: 'FEATURE_JOURNAL_INVALID', section: 'ORDERS' });
  assert.deepEqual(calls, ['PlaceItem']);
  assert.deepEqual(await run(schema, ctx => ctx.record.hold), { at: 2 });
  assert.deepEqual(f.record().hold, { at: 2 });
});
