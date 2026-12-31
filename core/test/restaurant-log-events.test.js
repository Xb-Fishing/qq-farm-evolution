const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { randomUUID } = require('node:crypto');

const temp = fs.realpathSync(os.tmpdir());
const root = fs.mkdtempSync(path.join(temp, 'farm-restaurant-logs-'));
assert.equal(path.dirname(fs.realpathSync(root)), temp);
process.env.FARM_DATA_DIR = root;
process.env.FARM_PRIVATE_CONFIG_FILE = path.join(root, 'none.json');
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const daily = require('../src/services/daily-events');
const { actionFromLog, observeAutomationLog } = require('../src/services/automation-observability');
const { log, logWarn, setLogHook } = require('../src/utils/utils');

function confirmed(overrides = {}) {
  return { module: 'restaurant', event: '餐厅托管', action: 'friendClean', result: 'ok',
    actionReceipt: { id: randomUUID(), at: Date.now() }, ...overrides };
}

test('手动操作、回查、未确认操作和无效回执只保留运行日志', () => {
  const writes = [];
  for (const override of [
    { event: '餐厅操作' }, { event: '餐厅核对' }, { event: ['餐厅托管'] }, { module: 'task' },
    { result: 'pending' }, { result: 'rejected' }, { result: 'checked' }, { result: 'reconciled' },
    { replayed: true }, { action: 'constructor' }, { action: ['tasks'] }, { action: 'unknown' },
    { actionReceipt: undefined }, { actionReceipt: { id: 'bad', at: Date.now() } },
    { actionReceipt: { id: randomUUID(), at: 0 } },
  ]) {
    const meta = confirmed(override);
    const row = observeAutomationLog('fixture', '餐厅', '领取成功', false, meta, (...args) => writes.push(args));
    assert.equal(row.meta.event, meta.event);
    assert.notEqual(row.meta.logKind, 'action');
    assert.equal(row.meta.actionReceipt, undefined);
    assert.equal(writes.length, 0, JSON.stringify(override));
  }
  assert.equal(daily.recordAutomationEvent('fixture', 'restaurant', '无回执'), false);
});

test('托管动作只用固定摘要，不带好友姓名、赠礼或原始消息', () => {
  const actions = ['tasks', 'active', 'clean', 'opening', 'pass', 'reunion', 'restock', 'replace',
    'trial', 'research', 'friendClean', 'mooch', 'study', 'recall', 'hire'];
  for (const action of actions) {
    const row = actionFromLog('合成昵称 赠礼明细', confirmed({ action }));
    assert.equal(row?.category, 'restaurant', action);
    assert.match(row.message, /^餐厅托管/);
    assert.doesNotMatch(row.message, /合成昵称|赠礼明细/);
  }
});

test('餐厅托管按账号、北京时间和回执去重，重启后仍只显示当日操作', () => {
  const meta = confirmed();
  const emit = (account, entry) => observeAutomationLog(account, '餐厅', '合成昵称 赠礼明细', false, entry);
  const row = emit('first', meta);
  assert.equal(row.meta.logKind, 'action');
  assert.equal(row.meta.actionReceipt, undefined);
  daily.resetForTest();
  emit('first', meta);
  emit('second', meta);
  for (const offset of [-86400000, 86400000]) {
    emit('first', confirmed({ actionReceipt: { id: randomUUID(), at: meta.actionReceipt.at + offset } }));
  }
  const today = daily.getTodayEvents('first');
  assert.equal(today.length, 1);
  assert.equal(today[0].type, 'auto_restaurant');
  assert.equal(today[0].id, meta.actionReceipt.id);
  assert.equal(today[0].at, meta.actionReceipt.at);
  assert.match(today[0].message, /帮好友打扫/);
  assert.doesNotMatch(JSON.stringify(today), /合成昵称|赠礼明细/);
  assert.deepEqual(daily.readPersistedTodayEvents('second'), today);
});

test('首页和服务端都能区分餐厅托管、手动、核对和已有模块', () => {
  const web = path.resolve(__dirname, '../../web');
  const ts = createRequire(path.join(web, 'package.json'))('typescript');
  const source = fs.readFileSync(path.join(web, 'src/utils/automation-observability.ts'), 'utf8');
  const ui = {};
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { exports: ui });
  const rows = [];
  setLogHook((tag, msg, isWarn, meta) => rows.push({ msg, isWarn, ...observeAutomationLog('panel', tag, msg, isWarn, meta) }));
  try {
    log('餐厅', '手动', { event: '餐厅操作', result: 'ok' });
    log('餐厅', '托管', confirmed());
    logWarn('餐厅', '待核对', confirmed({ result: 'pending' }));
    log('餐厅', '回查', { module: 'restaurant', event: '餐厅核对', result: 'checked' });
    log('牧场', '巡查', { module: 'ranch', event: 'ranch_schedule' });
  } finally { setLogHook(null); }
  assert.deepEqual(rows.map(row => row.tag), ['餐厅', '餐厅', '餐厅', '餐厅', '牧场']);
  const { filterLogs } = require('../src/runtime/runtime-state').createRuntimeState({});
  for (const [event, expected] of [['', ['手动', '托管', '待核对', '回查']], ['餐厅操作', ['手动']],
    ['餐厅托管', ['托管', '待核对']], ['餐厅核对', ['回查']]]) {
    const filter = { module: 'restaurant', event, keyword: '', isWarn: '' };
    if (event) assert.ok(ui.AUTOMATION_LOG_EVENT_GROUPS.some(group => group.value === event));
    assert.deepEqual(rows.filter(row => ui.matchesRuntimeLogFilter(row, filter)).map(row => row.msg), expected);
    assert.deepEqual(filterLogs(rows, filter).map(row => row.msg), expected);
  }
  const dailyRows = daily.getTodayEvents('panel');
  assert.equal(dailyRows.length, 1);
  assert.equal(ui.getDailyEventCategory(dailyRows[0]), 'restaurant');
  assert.equal(ui.AUTOMATION_CATEGORY_LABELS.restaurant, '餐厅');
  const dashboard = fs.readFileSync(path.join(web, 'src/views/Dashboard.vue'), 'utf8');
  assert.match(dashboard, /const modules = \[[^\]]*label: '餐厅', value: 'restaurant'/);
});
