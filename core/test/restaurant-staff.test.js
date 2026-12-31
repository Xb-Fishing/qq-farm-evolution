'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { encode, decode } = require('../src/services/restaurant-codec');
const { read, perform } = require('../src/services/restaurant-staff');

const wire = (type, body) => decode(type, encode(type, body));
const NOW = Date.parse('2026-12-31T19:00:00+08:00');
const GID = String(2n ** 53n + 1n);
const UNTIL = NOW + 21600000;
const changed = { code: 'RESTAURANT_QUOTE_CHANGED', outcome: 'not_sent' };
const quote = (tier = 1, wage = 18) => ({ tier_id: tier, wage, hire_sec: [0, 21600, 43200, 86400][tier] });
const system = (id = 7) => ({
  target: { source: 1, name: '小禾' }, cfg_id: id, state: 1, working_job: 1, hire_costs: [quote()],
});
const friend = () => ({ target: { source: 2, gid: GID, name: '小兰' }, state: 1, hire_costs: [quote()] });
const staff = () => ({ staff_id: 9, profile: { source: 1 }, cfg_id: 7, job: 1, end_at: UNTIL / 1000 });
const coin = count => ({ id: 1034, count });
const service = 'gamepb.restaurantpb.RestaurantStaffService';

function fixture(automatic = true) {
  const f = {
    employer: { staffs: [], max_staffs: 3, quotas: [{ job: 1 }, { job: 2, max: 0 }, { job: 3, max: 1 }] },
    candidates: [system()], reads: [], writes: [],
    receipt: { results: [{ source: 1, staff: staff() }], total_cost: coin(18) },
    ctx: {
      view: 'staff', automatic, gid: '41', coins: 80, now: () => NOW, assertCurrent() {},
      canHireFriend: gid => gid === GID,
      policy: {
        enabled: true, hire: true, hireFriends: false, hireCook: 1, hireServer: 1, hireGuard: 0, hireHours: 6,
        hireMaxCoins: 40, dailyCoins: 90, reserveCoins: 30, remainingCoins: 45,
      },
      async rpc(api, method, request, reply, body) {
        assert.equal(api, service);
        assert.equal(request, 'Empty');
        assert.deepEqual(body, {});
        assert.equal(encode(request, body).length, 0);
        f.reads.push(method);
        if (method === 'GetEmployOverview') return wire(reply, { employer_state: f.employer });
        assert.equal(method, 'GetStaffCandidates');
        return wire(reply, { candidates: f.candidates });
      },
      async send(api, method, request, reply, body) {
        assert.equal(api, service);
        assert.equal(method, 'HireStaff');
        f.writes.push(wire(request, body));
        return wire(reply, f.receipt);
      },
    },
    async offers() { return (await read(f.ctx)).actions; },
    async execute() {
      const [action] = await f.offers();
      assert.ok(action);
      return perform(f.ctx, action);
    },
  };
  return f;
}

test('系统员工只编码一个配置和岗位，保留原始工资，按两轮报价与实际回执确认', async () => {
  const f = fixture();
  const [action] = await f.offers();
  assert.equal(action.kind, 'hire');
  assert.equal(action.staffTarget, '7');
  assert.equal(action.cost, 18);
  assert.equal(f.writes.length, 0);
  const result = await perform(f.ctx, action);
  assert.equal(result.confirmed, true);
  assert.equal(result.hiredUntil, UNTIL);
  assert.deepEqual(f.reads, ['GetEmployOverview', 'GetStaffCandidates', 'GetEmployOverview', 'GetStaffCandidates']);
  assert.deepEqual(f.writes, [{ targets: [{ source: 1, tier_id: '1', job: 1, cfg_id: '7' }] }]);
  assert.deepEqual([...encode('StaffHireRequest', f.writes[0])], [10, 8, 8, 1, 24, 1, 32, 1, 48, 7]);
});

test('手动可选择任一合规档位，自动只用选定时长，按薪资排序且同价系统员工优先', async () => {
  const f = fixture(false);
  Object.assign(f.ctx.policy, { hire: false, enabled: false, hireCook: 0, hireHours: 12, hireMaxCoins: 1 });
  f.candidates[0].hire_costs.push(quote(2, 30), quote(3, 42));
  const manual = await read(f.ctx);
  assert.deepEqual(manual.actions.map(a => a.seconds), [21600, 43200, 86400]);
  for (const { key, detail } of manual.actions) {
    assert.equal(manual.rows.filter(r => r.actionKey === key).length, 1);
    assert.match(detail, /厨师.*小时/);
  }
  f.ctx.automatic = true;
  Object.assign(f.ctx.policy, { hire: true, enabled: true, hireCook: 1, hireMaxCoins: 30 });
  assert.deepEqual((await f.offers()).map(a => a.cost), [30]);
  f.ctx.policy.hireFriends = true;
  const other = friend();
  other.hire_costs = [quote(2, 30)];
  f.candidates.unshift(other);
  assert.equal((await f.offers())[0].source, 1);
  other.hire_costs = [quote(2, 29)];
  assert.equal((await f.offers())[0].source, 2);
});

test('离岗先看最新名额与名单，不按本机倒计时越过未释放的职位', async () => {
  const f = fixture();
  f.employer.staffs = [{ ...staff(), end_at: NOW / 1000 - 1 }];
  f.employer.quotas[0].count = 1;
  const first = await read(f.ctx);
  assert.equal(first.actions.length, 0);
  assert.ok(first.rows.length);
  f.employer.staffs = [];
  assert.equal((await f.offers()).length, 0);
  f.employer.quotas[0].count = 0;
  assert.equal((await f.execute()).confirmed, true);
  assert.equal(f.writes.length, 1);
});

test('岗位总量、岗位配额、目标人数各自限制雇佣，安保需要明确可用名额', async () => {
  const f = fixture();
  f.employer.staffs = [{ ...staff(), cfg_id: 8, end_at: 0 }];
  f.employer.quotas[0].count = 1;
  assert.equal((await f.offers()).length, 0);
  f.ctx.policy.hireCook = 2;
  assert.equal((await f.offers()).length, 1);
  f.employer.quotas[0].max = 1;
  assert.equal((await f.offers()).length, 0);
  f.employer.quotas[0].max = 0;
  f.employer.max_staffs = 1;
  assert.equal((await f.offers()).length, 0);
  f.employer.max_staffs = 3;
  f.candidates[0].working_job = 3;
  assert.equal((await f.offers()).length, 0);
  f.ctx.policy.hireGuard = 1;
  assert.equal((await f.offers()).length, 1);
  f.employer.quotas[2].max = 0;
  assert.equal((await f.offers()).length, 0);
});

test('余额与保留、单笔与每日上限、缺失工资或档位冲突均不能放行', async () => {
  for (const update of [
    f => { f.ctx.coins = 47; }, f => { f.ctx.coins = null; },
    f => { f.ctx.policy.dailyCoins = 17; }, f => { f.ctx.policy.remainingCoins = 17; },
    f => { f.ctx.policy.hireMaxCoins = 17; }, f => { f.ctx.policy.hireHours = 12; },
    f => { f.ctx.policy.hire = false; }, f => { f.ctx.policy.enabled = false; },
    f => { delete f.candidates[0].hire_costs[0].wage; },
    f => { f.candidates[0].hire_costs.push(quote()); },
    f => { f.candidates[0].hire_costs = [quote(1, -1)]; },
    f => { f.candidates[0].hire_costs[0].tier_id = 3; },
    f => { f.candidates[0].hire_costs[0].hire_sec = 22000; },
    f => { f.candidates[0].hire_costs[0].wage = GID; },
  ]) {
    const f = fixture();
    update(f);
    assert.equal((await f.offers()).length, 0);
    assert.equal(f.writes.length, 0);
  }
  const zero = fixture();
  zero.candidates[0].hire_costs[0].wage = 0;
  delete zero.receipt.total_cost;
  assert.equal((await zero.execute()).confirmed, true);
});

test('复读时身份、档位、价格、岗位或名额变化均在预占前停止，重复与冲突候选同样拒绝', async () => {
  for (const update of [
    f => { f.candidates[0].cfg_id = 8; },
    f => { f.candidates[0].target.gid = 42; },
    f => { f.candidates[0].target.source = 3; },
    f => { f.candidates[0].state = 2; },
    f => { f.candidates[0].end_at = UNTIL; },
    f => { f.candidates[0].shop = Buffer.alloc(0); },
    f => { f.candidates[0].employer_shop = Buffer.alloc(0); },
    f => { f.candidates[0].working_job = 2; },
    f => { f.candidates[0].hire_costs = [quote(2)]; },
    f => { f.candidates[0].hire_costs[0].wage++; },
    f => { f.candidates.push({ ...system(), state: 2 }); },
    f => { f.employer.quotas.push({ job: 1 }); },
    f => { f.employer.quotas.shift(); },
    f => { f.employer.max_staffs++; },
    f => { f.employer.quotas[0].max = 2; },
    f => { f.employer.staffs = [staff()]; },
    f => { f.employer.quotas[0].count = 2; },
    f => { f.ctx.policy.hire = false; },
  ]) {
    const f = fixture();
    const [action] = await f.offers();
    update(f);
    await assert.rejects(perform(f.ctx, action), changed);
    assert.equal(f.writes.length, 0);
  }
});

test('好友仅按独立授权、可访问名单、准确身份和职位雇佣，拒绝本人及陌生人', async () => {
  const f = fixture();
  f.candidates = [friend()];
  assert.equal((await f.offers()).length, 0);
  f.ctx.automatic = false;
  assert.deepEqual((await f.offers()).map(a => a.job), [1, 2, 3]);
  f.ctx.automatic = true;
  f.ctx.policy.hireFriends = true;
  assert.deepEqual((await f.offers()).map(a => a.job), [1, 2]);
  f.ctx.gid = GID;
  assert.equal((await f.offers()).length, 0);
  f.ctx.gid = '41';
  f.candidates[0].target.source = 3;
  assert.equal((await f.offers()).length, 0);
  f.candidates[0].target.source = 2;
  f.candidates[0].working_job = 2;
  const [action] = await f.offers();
  assert.ok(!action.key.includes(GID) && !action.detail.includes(GID));
  assert.equal(action.job, 2);
  f.ctx.canHireFriend = () => false;
  await assert.rejects(perform(f.ctx, action), changed);
  assert.equal(f.writes.length, 0);
  f.ctx.canHireFriend = gid => gid === GID;
  f.receipt.results = [{ source: 2, gid: GID, staff: { employment_id: GID, profile: { source: 2, gid: GID }, job: 2, end_at: UNTIL } }];
  assert.equal((await f.execute()).hiredUntil, UNTIL);
  assert.deepEqual(f.writes, [{ targets: [{ source: 2, target_id: GID, tier_id: '1', job: 2 }] }]);
});

test('成功须同一次回执证明唯一目标、到岗、期限与准确扣费，超额占用按实保留', async () => {
  for (const change of [
    r => { r.results = []; }, r => { r.results.push(r.results[0]); },
    r => { r.results[0].source = 2; }, r => { r.results[0].code = 4; },
    r => { delete r.results[0].staff; }, r => { r.results[0].staff.job = 2; },
    r => { r.results[0].staff.cfg_id = 8; }, r => { delete r.results[0].staff.staff_id; },
    r => { r.results[0].staff.profile.source = 2; }, r => { r.results[0].staff.end_at = NOW / 1000; },
    r => { r.total_cost = coin(17); }, r => { r.total_cost.id = 1035; }, r => { delete r.total_cost; },
  ]) {
    const f = fixture();
    change(f.receipt);
    const result = await f.execute();
    assert.equal(result.confirmed, false);
    assert.ok(!result.rejected);
    assert.equal(f.writes.length, 1);
  }
  const f = fixture();
  f.receipt.total_cost = coin(65);
  assert.equal((await f.execute()).chargedCoins, 65);
});

test('好友回执只释放明确且无矛盾的拒绝，冲突身份或扣费不明均保留待核对', async () => {
  const f = fixture();
  f.ctx.policy.hireFriends = true;
  f.candidates = [friend()];
  const employee = { job: 1, employment_id: '1', profile: { source: 2, gid: '41' }, end_at: UNTIL };
  f.receipt.results = [{ source: 2, gid: GID, staff: employee }];
  assert.equal((await f.execute()).confirmed, false);
  f.receipt.results = [{ source: 2, gid: GID, code: 3 }];
  const paid = await f.execute();
  assert.ok(!paid.confirmed && !paid.rejected);
  delete f.receipt.total_cost;
  assert.equal((await f.execute()).rejected, true);
  f.receipt.results[0].gid = '42';
  assert.ok(!(await f.execute()).rejected);
});

test('好友候选缺有效名单或权限变化时停止，雇佣请求不会外带原始编号之外的身份字段', async () => {
  const f = fixture(false);
  f.candidates = [friend()];
  delete f.ctx.canHireFriend;
  assert.equal((await f.offers()).length, 0);
  f.ctx.canHireFriend = () => true;
  const [action] = await f.offers();
  f.ctx.assertCurrent = () => { f.ctx.canHireFriend = () => false; };
  await assert.rejects(perform(f.ctx, action), changed);
  assert.equal(f.writes.length, 0);
  const encoded = encode('StaffHireRequest', { targets: [{ source: 2, target_id: GID, tier_id: 1, job: 3 }] });
  assert.deepEqual([...encoded], [10, 15, 8, 2, 16, 129, 128, 128, 128, 128, 128, 128, 16, 24, 1, 32, 3]);
});

test('未开店不进入雇佣，切号或已在岗的不同来源候选不发出请求', async () => {
  const f = fixture();
  f.ctx.shopUnconfirmed = true;
  assert.equal((await f.offers()).length, 0);
  assert.equal(f.reads.length, 0);
  f.ctx.shopUnconfirmed = false;
  const [action] = await f.offers();
  f.ctx.gid = '42';
  await assert.rejects(perform(f.ctx, action), changed);
  f.ctx.policy.hireFriends = true;
  f.candidates = [friend()];
  f.employer.staffs = [{ employment_id: '33', profile: { source: 2, gid: GID }, job: 1, end_at: UNTIL }];
  f.employer.quotas[0].count = 1;
  assert.equal((await f.offers()).length, 0);
  f.candidates = [system(10)];
  f.candidates[0].working_job = 2;
  assert.equal((await f.offers()).length, 1);
  assert.equal(f.writes.length, 0);
});

test('过短、过长和与报价不符的期限不能报告成功，明确的免费报价也需完整回执', async () => {
  for (const time of [NOW + 1, NOW + 43200000, NOW + 86400000, GID]) {
    const f = fixture();
    f.receipt.results[0].staff.end_at = time;
    const pending = await f.execute();
    assert.ok(!pending.confirmed && pending.costUnclear);
  }
  const f = fixture();
  f.candidates[0].hire_costs[0].wage = 0;
  assert.equal((await f.execute()).confirmed, false);
  f.receipt.total_cost = coin(0);
  f.receipt.results[0].staff.end_at = UNTIL / 1000;
  assert.equal((await f.execute()).confirmed, true);
});

test('未收齐回执时不以候选状态推断成功，不在本次操作中重新发送', async () => {
  const f = fixture();
  const send = f.ctx.send;
  f.ctx.send = async (...args) => {
    await send(...args);
    throw new Error('服务未返回结果');
  };
  await assert.rejects(f.execute(), /未返回结果/);
  assert.equal(f.writes.length, 1);
});

test('在岗身份按来源隔离，满员也向账本提供名单，重读失效不复用旧名单', async () => {
  const f = fixture();
  f.employer.max_staffs = 2;
  f.employer.staffs = [staff(), { job: 2, profile: { gid: 7, source: 2 }, end_at: UNTIL }];
  f.employer.quotas[0].count = 1;
  f.employer.quotas[1].count = 1;
  assert.equal((await f.offers()).length, 0);
  assert.deepEqual(f.ctx.staffOccupants, new Set(['1:7', '2:7']));
  assert.deepEqual(f.reads, ['GetEmployOverview']);
  f.employer.staffs[0].profile.source = 2;
  assert.equal((await f.offers()).length, 0);
  assert.equal(f.ctx.staffOccupants, undefined);
});

test('识别雇佣请求中的分享字段，正常请求省略该字段', () => {
  for (const ark_token of ['', 'x']) {
    const body = { targets: [{ source: 2, ark_token }] };
    assert.deepEqual(wire('StaffHireRequest', body), body);
  }
});

test('按报价和收发窗口核对任职结束时间，成功摘要不包含好友名字和编号', async () => {
  for (const tier of [1, 2, 3]) {
    const f = fixture(false);
    const person = friend();
    person.hire_costs = [quote(tier)];
    const duration = person.hire_costs[0].hire_sec;
    f.candidates = [person];
    f.ctx.now = () => NOW + (f.writes.length ? 3200 : 900);
    const end = NOW / 1000 + duration + (tier - 1);
    f.receipt.results = [{ source: 2, gid: GID, staff: { job: 1, staff_id: 9, end_at: end } }];
    const answer = await f.execute();
    assert.equal(answer.hiredUntil, end * 1000);
    assert.ok(answer.confirmed);
    assert.ok(!answer.message.includes(person.target.name) && !answer.message.includes(GID));
    assert.match(answer.message, /好友.*厨师.*小时.*18/);
  }
});
