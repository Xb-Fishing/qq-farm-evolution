const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-farm-daily-routine-'));
process.env.FARM_DATA_DIR = dataDir;

const state = require('../src/services/daily-routine-state');
const { isNotVipError } = require('../src/services/qqvip');

class UtcLocalDate extends Date {
  getFullYear() { return this.getUTCFullYear(); }
  getMonth() { return this.getUTCMonth(); }
  getDate() { return this.getUTCDate(); }
}

test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

test('daily routine completion survives worker memory reset and stays account-scoped', () => {
  const today = new Date('2026-08-24T12:00:00Z');
  assert.equal(state.isDailyRoutineDone('1', 'email_rewards', today), false);
  assert.equal(state.markDailyRoutineDone('1', 'email_rewards', today), true);
  state.resetMemoryForTest();
  assert.equal(state.isDailyRoutineDone('1', 'email_rewards', today), true);
  assert.equal(state.isDailyRoutineDone('2', 'email_rewards', today), false);
});

test('daily routine completion expires on the next local date', () => {
  state.resetMemoryForTest();
  assert.equal(
    state.isDailyRoutineDone('1', 'email_rewards', new Date('2026-08-25T12:00:00Z')),
    false
  );
});

test('non-VIP is a known terminal daily result, not an unknown retry target', () => {
  assert.equal(isNotVipError(new Error('code=1020001 非QQ会员')), true);
  assert.equal(isNotVipError(new Error('请求超时: RefreshVipInfo')), false);
  assert.equal(isNotVipError(new Error('未知错误码')), false);
});

test('worker startup consults persisted daily state without forcing completed RPCs', () => {
  const worker = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'worker.js'), 'utf8');
  assert.match(worker, /runDailyRoutineStep\('email_rewards'/);
  assert.match(worker, /runDailyRoutineStep\('vip_daily_gift'/);
  assert.match(worker, /withPersistedDone\('mall_free_gifts'/);
  const start = worker.indexOf('function startDailyRoutineTimer');
  const end = worker.indexOf('// 神秘商人可能在登录后的任意时间出现', start);
  const timer = worker.slice(start, end);
  assert.match(timer, /runDailyRoutines\(false\)\.catch/);
  assert.doesNotMatch(timer, /runDailyRoutines\(true\)/);
});

test('unknown pushes are evidence-only with a bounded type set and no retry branch', () => {
  const network = fs.readFileSync(path.join(__dirname, '..', 'src', 'utils', 'network.js'), 'utf8');
  const start = network.indexOf('// 未识别推送绝不触发新接口或重试');
  const end = network.indexOf('\n    } catch (e)', start);
  const block = network.slice(start, end);
  assert.match(block, /MAX_UNKNOWN_NOTIFY_TYPES/);
  assert.match(block, /不响应\/不重试/);
  assert.doesNotMatch(block, /sendMsg(?:Async)?\(/);
  assert.doesNotMatch(block, /setTimeout/);
});

test('mall gifts recheck unreliable legacy successes once and reset at midnight in China', () => {
  const now = new Date('2026-12-12T15:59:20.000Z');
  const save = path.join(dataDir, 'daily-routine-mall.json');
  fs.writeFileSync(save, JSON.stringify({ date: state.getDateKey(now), done: { mall_free_gifts: true, email_rewards: true } }));
  assert.equal(state.isDailyRoutineDone('mall', 'mall_free_gifts', now), false);
  assert.equal(state.isDailyRoutineDone('mall', 'email_rewards', now), true);
  assert.equal(state.markDailyRoutineDone('mall', 'mall_free_gifts', now), true);
  state.resetMemoryForTest();
  assert.equal(state.isDailyRoutineDone('mall', 'mall_free_gifts', now), true);
  assert.equal(state.isDailyRoutineDone('mall', 'mall_free_gifts', new Date('2026-12-12T16:00:00.000Z')), false);
});

test('mall completion and its separate manual reminder survive restarts only for this account and quota day', () => {
  const now = new Date('2026-12-12T15:59:59Z');
  assert.equal(state.markDailyRoutineDone('daily', 'mall_free_gifts', now, { adRequired: true }), true);
  state.resetMemoryForTest();
  assert.equal(state.isDailyRoutineDone('daily', 'mall_free_gifts', now), true);
  assert.equal(state.hasManualAdGift('daily', now), true);
  assert.equal(state.hasManualAdGift('elsewhere', now), false);
  assert.equal(state.hasManualAdGift('daily', new Date(now.getTime() + 1000)), false);
  assert.equal(state.markDailyRoutineDone('daily', 'mall_free_gifts', now, { adRequired: false }), true);
  state.resetMemoryForTest();
  assert.equal(state.hasManualAdGift('daily', now), false);
  assert.equal(state.isDailyRoutineDone('daily', 'mall_free_gifts', now), true);
});

test('UTC midnight preserves the mall quota through repeated reads, restart and ordinary task writes', () => {
  const before = new UtcLocalDate('2026-12-12T23:59:59Z');
  const after = new UtcLocalDate('2026-12-13T00:00:00Z');
  const nextQuota = new UtcLocalDate('2026-12-13T16:00:00Z');
  const account = 'mall-utc';
  assert.notEqual(state.getDateKey(before), state.getDateKey(after));
  assert.equal(state.getDateKey(after), state.getDateKey(nextQuota));
  state.markDailyRoutineDone(account, 'mall_free_gifts', before, { adRequired: true });
  state.markDailyRoutineDone(account, 'daily_share', before);
  const checkMall = () => {
    assert.equal(state.isDailyRoutineDone(account, 'mall_free_gifts', after), true);
    assert.equal(state.hasManualAdGift(account, after), true);
    assert.equal(state.isDailyRoutineDone(account, 'daily_share', after), false);
  };
  checkMall();
  checkMall();
  state.resetMemoryForTest();
  checkMall();
  assert.equal(state.markDailyRoutineDone(account, 'vip_daily_gift', after), true);
  state.resetMemoryForTest();
  checkMall();
  assert.equal(state.isDailyRoutineDone(account, 'vip_daily_gift', after), true);
  assert.equal(state.isDailyRoutineDone('another-mall-utc', 'mall_free_gifts', after), false);
  assert.equal(state.hasManualAdGift('another-mall-utc', after), false);
  assert.equal(state.isDailyRoutineDone(account, 'mall_free_gifts', nextQuota), false);
  assert.equal(state.hasManualAdGift(account, nextQuota), false);
  assert.equal(state.isDailyRoutineDone(account, 'vip_daily_gift', nextQuota), true);
});

test('UTC rollover only carries current quota markers with the expected shape', () => {
  const after = new UtcLocalDate('2026-12-13T00:00:00Z');
  const quota = '2026-12-13';
  const cases = [
    { done: { mall_free_gifts: true, mallAdDay: quota } },
    { done: { mall_free_gifts: [quota], mallAdDay: quota } },
    { done: { mallAdDay: quota } },
    { done: { mall_free_gifts: '2026-12-12', mallAdDay: '2026-12-12' } },
    { done: { mall_free_gifts: '2026-12-14', mallAdDay: '2026-12-14' } },
    { date: '2026-12-14', done: { mall_free_gifts: quota, mallAdDay: quota } },
    { date: '2026-12-11', done: { mall_free_gifts: quota, mallAdDay: quota } },
    { date: '2026-11-31', done: { mall_free_gifts: quota, mallAdDay: quota } },
    { done: { mall_free_gifts: quota, mallAdDay: [quota] }, completed: true },
    { done: { mall_free_gifts: quota, mallAdDay: '2026-12-12' }, completed: true },
    { done: { mall_free_gifts: quota }, completed: true },
  ];
  cases.forEach(({ date = '2026-12-12', done, completed = false }, index) => {
    const account = `mall-marker-${index}`;
    fs.writeFileSync(path.join(dataDir, `daily-routine-${account}.json`), JSON.stringify({ date, done }));
    assert.equal(state.isDailyRoutineDone(account, 'mall_free_gifts', after), completed, account);
    assert.equal(state.hasManualAdGift(account, after), false, account);
  });
});

test('worker publishes the ad notice after a cold start across UTC midnight without a second daily order', async () => {
  const vm = require('node:vm');
  const worker = fs.readFileSync(path.join(__dirname, '../src/core/worker.js'), 'utf8');
  const actual = name => {
    const start = worker.indexOf(`async function ${name}(`);
    assert.ok(start > 0);
    return worker.slice(start, worker.indexOf('\n}', start) + 2);
  };
  let runs = 0;
  let gift = { doneToday: false };
  let clock = Date.parse('2026-12-12T23:59:59Z');
  class WorkerDate extends UtcLocalDate {
    constructor() { super(clock); }
  }
  const ctx = vm.createContext({
    ...state, Date: WorkerDate, process: { env: { FARM_ACCOUNT_ID: 'daily-worker' } },
    isDailyRoutineDone: (account, key) => state.isDailyRoutineDone(account, key, new WorkerDate()),
    hasManualAdGift: account => state.hasManualAdGift(account, new WorkerDate()),
    getAutomation: () => ({}), getFreeGiftDailyState: () => gift, pauseRemainMsNow: () => 0,
    getTaskDailyStateLikeApp: null, getTaskClaimDailyState: null, getGrowthTaskStateLikeApp: null,
    getEmailDailyState: null, getShareDailyState: null, getVipDailyState: null, getMonthCardDailyState: null });
  vm.runInContext([actual('runDailyRoutineStep'), actual('getDailyGiftOverview')].join('\n'), ctx);
  const step = () => ctx.runDailyRoutineStep('mall_free_gifts', async () => {
    runs++;
    gift = { doneToday: true, adRequired: true, lastClaimAt: clock, lastCheckAt: clock };
  }, ctx.getFreeGiftDailyState);
  const record = async () => (await ctx.getDailyGiftOverview()).gifts.find(row => row.key === 'mall_free_gifts');
  await step();
  assert.equal((await record()).doneToday, true);
  assert.equal((await record()).adRequired, true);
  clock += 1000;
  state.resetMemoryForTest();
  gift = { doneToday: false };
  await step();
  assert.equal(runs, 1);
  assert.equal((await record()).doneToday, true);
  assert.equal((await record()).adRequired, true);
  ctx.process.env.FARM_ACCOUNT_ID = 'other-worker';
  assert.equal((await record()).adRequired, false);
  assert.equal((await record()).doneToday, false);
});
