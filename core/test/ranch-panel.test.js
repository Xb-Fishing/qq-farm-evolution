'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const temp = fs.realpathSync(os.tmpdir());
const repo = fs.realpathSync(path.join(__dirname, '../..'));
assert.ok(temp !== repo && !temp.startsWith(repo + path.sep));
const prefix = path.resolve(temp, 'farm-ranch-panel-');
assert.equal(path.dirname(prefix), temp);
const privateDir = fs.mkdtempSync(prefix);
assert.equal(fs.realpathSync(privateDir), privateDir);
function fixturePath(name) {
  const target = path.resolve(privateDir, name);
  assert.equal(path.dirname(target), privateDir);
  assert.equal(fs.existsSync(target), false);
  return target;
}
process.env.FARM_DATA_DIR = privateDir;
process.env.FARM_PRIVATE_CONFIG_FILE = fixturePath('private-config.json');
process.env.FARM_LOG_DIR = fixturePath('logs');
process.env.FARM_SESSION_LOG_DIR = fixturePath('session-logs');
const h = require('./activity-availability.test');
const { DEFAULT_POLICY, targetTypes } = require('../src/services/ranch-policy');
const state = () => ({ level: 1, grass: '30', currencies: [], facilities: [], cubs: [], inventory: [],
  animals: [{ id: 7, ranchId: '11', name: '鸡', canProduce: true }], tasks: [], lastOperation: null });
const roots = [];
test.after(() => {
  try { for (const root of roots) h.render(null, root); }
  finally {
    assert.equal(fs.realpathSync(privateDir), privateDir);
    fs.rmSync(privateDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(privateDir), false);
  }
});
function fixture(initialPolicy = {}, initialState = state()) {
  const maturities = [];
  const posts = []; let read = async () => ({ data: { ok: true, data: initialState } }); let prepare; let operate; let acknowledge; let cancel;
  const api = {
    get: async (url, config) => url.endsWith('/automation') ? { data: { ok: true, data: { policy: { ...DEFAULT_POLICY, ...initialPolicy }, targetTypes, revision: 0, friendMaturities: [...maturities] } } } : read(url, config),
    post: async (url, body, config) => {
      posts.push({ url, body, config });
      if (url.endsWith('/prepare')) return prepare ? prepare() : { data: { ok: true, data: { id: 'synthetic-quote', label: '牧场生产', count: 1, costItems: [], expiresAt: Date.now() + 60000 } } };
      if (url.endsWith('/automation')) return { data: { ok: true, data: { policy: body, targetTypes, revision: 1 } } };
      if (url.endsWith('/operate') && operate) return operate();
      if ((url.endsWith('/acknowledge') || url.endsWith('/reconcile-feed')) && acknowledge) return acknowledge(body);
      if (url.endsWith('/cancel')) return cancel ? cancel() : { data: { ok: true, data: { cancelled: true } } };
      return { data: { ok: true, data: { outcome: 'confirmed', completed: 1, rewards: [], snapshot: state() } } };
    },
  };
  const p = h.pinia.createPinia(); h.pinia.setActivePinia(p);
  let storeModule;
  // The custom renderer has no DOM classList; only CSS transitions are replaced.
  const vue = { ...h.vue, Transition: { setup: (_props, { slots }) => () => slots.default?.() } };
  const resolve = spec => spec === 'vue' ? vue : spec === 'pinia' ? h.pinia
    : spec === '@/api' ? { __esModule: true, default: api } : spec === '@/stores/ranch' ? storeModule : undefined;
  storeModule = h.evaluateModule(fs.readFileSync(path.join(h.WEB, 'src/stores/ranch.ts'), 'utf8'), resolve);
  const store = storeModule.useRanchStore(p);
  const Panel = h.compileSfcModule(path.join(h.WEB, 'src/components/activity/RanchPanel.vue'), resolve);
  const root = h.makeNode('root'); roots.push(root);
  const mount = id => h.render(h.vue.h(Panel, { accountId: id }), root);
  mount('account-a');
  return { root, store, posts, mount, maturities, read: fn => { read = fn; }, prepare: fn => { prepare = fn; }, operate: fn => { operate = fn; }, acknowledge: fn => { acknowledge = fn; }, cancel: fn => { cancel = fn; } };
}
const button = (root, label) => h.buttonsOf(root).find(x => h.textOf(x).includes(label));
const giftReward = { id: '80021', name: '无机罐头（1小时）', count: '5' };
const giftState = mallGift => ({ data: { ok: true, data: { ...state(), mallGift } } });
const giftQuote = id => ({ data: { ok: true, data: { id, label: '领取牧场每日礼包', count: 1,
  costItems: [], expectedRewards: [giftReward], validForMs: 60000 } } });
const giftBadge = root => h.findAll(root, node => node.props['aria-label'] === '可领取').length;

test('decoded ranch mutations keep the species name and render one label per animal without writes', async () => {
  const codec = require('../src/services/ranch-codec');
  const { normalizeState } = require('../src/services/ranch-model');
  const decode = (message, value) => codec.decode(message, codec.encode(message, value));
  const animals = [undefined, 0, 1, 2, 9].map((type, index) => ({
    animal_inst_id: index + 1, ranch_inst_id: 11, animal_id: 60002, slot_index: index + 1, can_harvest: true,
    ...(type === undefined ? {} : { mutation: { mutation_type: type } }),
  }));
  const snapshot = normalizeState({
    bag: decode('GetBagReply', { global_scene_id: 2 }),
    cells: decode('AllCellsReply', { facilities: [{
      instance_id: 11, facility_id: 6001002, module_type: 6, state: 1, level: 2, capacity: 5,
      ranch: { ranch_inst_id: 11, capacity: 5, animal_count: 5, animals },
    }] }),
  });
  const expected = ['鸭', '鸭', '巨大鸭', '闪耀鸭', '鸭'];
  assert.deepEqual(snapshot.animals.map(animal => animal.name), expected);
  const { root, posts } = fixture({}, snapshot);
  await h.flush();
  const labels = h.findAll(root, node => node.tag === 'span' && expected.includes(h.textOf(node)));
  assert.deepEqual(labels.map(h.textOf), expected);
  assert.match(h.textOf(labels[3].parent), /^闪耀鸭/);
  assert.equal((h.textOf(labels[3].parent).match(/闪耀/g) || []).length, 1);
  assert.deepEqual(posts, []);
});

test('the ranch tab distinguishes balances, progress and daily receipts, including zero, max level and a missing snapshot', () => {
  assert.match(fs.readFileSync(path.join(h.WEB, 'src/views/Ranch.vue'), 'utf8'), /<RanchStats :snapshot="snapshot"/);
  const component = h.compileSfcModule(path.join(h.WEB, 'src/components/activity/RanchStats.vue'), spec => spec === 'vue' ? h.vue : undefined);
  const root = h.makeNode('root'); roots.push(root);
  const show = (snapshot, liveEarnings = null) => h.render(h.vue.h(component, { snapshot, liveEarnings }), root);
  const snap = { level: 3, exp: '160', currentExp: '0', neededExp: '125',
    currencies: [{ id: '1007', total: '9007199254740993' }, { id: '1008', total: '41' }],
    dailyEarnings: { day: '2026-12-10', revision: 4, amounts: { 1001: '19', 1005: '0', 1007: '1', 1008: '2', 1102: '30601', 7002: '3' },
      yesterday: { day: '2026-12-09', revision: 2, amounts: { 1102: '9010' } } } };
  show(snap);
  const text = h.textOf(root).replace(/\s+/g, '');
  for (const expected of ['0/125', '金券余额9007199254740993', '松果余额41', '2026-12-10', '今日经验30,601昨日9,010', '金券1', '松果2', '便便3'])
    assert.ok(text.includes(expected), expected);
  assert.doesNotMatch(text, /金币|金豆/);
  const bar = h.findAll(root, node => node.tag === 'progress')[0];
  assert.equal(bar.props.max, 125);
  assert.equal(bar.props.value, 0);
  const live = { ...snap.dailyEarnings, revision: 5, amounts: { ...snap.dailyEarnings.amounts, 1008: '122' } };
  show(snap, live);
  assert.match(h.textOf(root).replace(/\s+/g, ''), /松果122/);
  show({ ...snap, dailyEarnings: live }, snap.dailyEarnings);
  assert.match(h.textOf(root).replace(/\s+/g, ''), /松果122/);
  show(snap, { day: '2026-12-11', revision: 0, amounts: { 1008: '0' } });
  assert.match(h.textOf(root).replace(/\s+/g, ''), /2026-12-11.*松果0/);
  show({ ...snap, level: 65, exp: '5222000', neededExp: null });
  assert.match(h.textOf(root), /至少\s*65\s*级.*5222000/);
  assert.doesNotMatch(h.textOf(root), /已达最高等级/);
  show({ ...snap, level: 82, levelCub: '安哥拉兔', exp: '8100000', currentExp: null, neededExp: null });
  assert.match(h.textOf(root), /至少\s*82\s*级.*8100000.*根据已解锁的安哥拉兔确认/s);
  assert.equal(h.findAll(root, node => node.tag === 'progress').length, 0);
  show({ ...snap, level: 83, levelCap: 90, levelFromTask: true, exp: '8100000', currentExp: null, neededExp: null });
  assert.match(h.textOf(root).replace(/\s+/g, ''), /上限90级至少83级.*根据牧场成长任务进度确认/);
  show({ ...snap, level: 90, levelCap: 90, levelFromTask: true, levelState: 'max', exp: '9000000', currentExp: null, neededExp: null });
  assert.match(h.textOf(root).replace(/\s+/g, ''), /90级已满级.*9000000/);
  assert.doesNotMatch(h.textOf(root), /至少/);
  show(null);
  assert.doesNotMatch(h.textOf(root), /8100000|安哥拉兔|5222000|9007199254740993|2026-12-10/);
  assert.equal(h.findAll(root, node => node.tag === 'progress').length, 0);
});

test('农场和牧场倒计时使用各自的时间及成熟提示，并与当前账号同步', async t => {
  const at = Date.UTC(2026, 11, 21, 15, 59, 49, 900);
  t.mock.timers.enable({ apis: ['Date'], now: at });
  const store = h.vue.reactive({ currentStatusReady: true, statusReceivedAt: Date.now(), status: {
    connection: { connected: true }, status: { platform: 'qq' },
    nextChecks: { harvestRemainSec: 3723, farmRemainSec: 32, helpRemainSec: 410, stealRemainSec: 266, stealEnabled: true },
    ranchNextChecks: { harvestRemainSec: 0, farmRemainSec: 19, helpRemainSec: 410, stealRemainSec: 83, stealTimePartial: true, stealEnabled: true },
  } });
  const resolve = spec => spec === 'vue' ? h.vue : spec === '@/stores/status' ? { useStatusStore: () => store }
    : spec === '@vueuse/core' ? { useIntervalFn() {} } : undefined;
  const card = h.compileSfcModule(path.join(h.WEB, 'src/components/CheckCountdowns.vue'), resolve);
  assert.match(fs.readFileSync(path.join(h.WEB, 'src/views/Dashboard.vue'), 'utf8'), /<CheckCountdowns\s*\/>/);
  assert.match(fs.readFileSync(path.join(h.WEB, 'src/views/Ranch.vue'), 'utf8'), /<CheckCountdowns ranch\s*\/>/);
  const farm = h.makeNode('root'), ranch = h.makeNode('root'); roots.push(farm, ranch);
  h.render(h.vue.h(card), farm); h.render(h.vue.h(card, { ranch: true }), ranch);
  assert.match(h.textOf(farm), /最近收获.*01:01.*01:02:03/s);
  assert.match(h.textOf(ranch), /最近收获.*已到收获时间/s);
  assert.doesNotMatch(h.textOf(ranch), /01:01/);
  store.status.ranchNextChecks.harvestRemainSec = 10;
  await h.flush();
  assert.match(h.textOf(ranch), /最近收获.*23:59.*00:00:10/s);
  assert.match(h.textOf(farm), /农场.*00:00:32.*帮助.*00:06:50.*偷菜.*00:04:26/s);
  assert.doesNotMatch(h.textOf(farm), /部分好友|偷产物/);
  assert.match(h.textOf(ranch), /牧场.*00:00:19.*帮助.*00:06:50.*偷产物.*00:01:23.*部分好友成熟时刻不可见/s);
  assert.doesNotMatch(h.textOf(ranch), /农场|偷菜|00:04:26/);
  Object.assign(store.status.ranchNextChecks, { stealRemainSec: 3, stealKnownRemainSec: 83 });
  await h.flush();
  assert.match(h.textOf(ranch), /偷产物.*00:01:23/s, 'nearer background pages cannot replace the earliest known maturity');
  assert.doesNotMatch(h.textOf(ranch), /00:00:03/);
  store.currentStatusReady = false; await h.flush();
  for (const root of [farm, ranch]) assert.doesNotMatch(h.textOf(root), /最近收获|23:59|01:01/);
  for (const root of [farm, ranch]) assert.equal((h.textOf(root).match(/--:--:--/g) || []).length, 3);
  store.currentStatusReady = true; store.status.connection.connected = false; await h.flush();
  for (const root of [farm, ranch]) assert.equal((h.textOf(root).match(/账号未登录/g) || []).length, 3);
  store.status.connection.connected = true; store.status.status.platform = 'wx';
  store.status.ranchNextChecks.stealTimePartial = false;
  store.status.ranchNextChecks.stealEnabled = false; await h.flush();
  assert.match(h.textOf(ranch), /已关闭/); assert.doesNotMatch(h.textOf(ranch), /部分好友/);
  assert.match(h.textOf(farm), /部分好友/);
  Object.assign(store.status.ranchNextChecks, { farmEnabled: false, helpEnabled: false, stealEnabled: true, stealScheduled: false });
  await h.flush();
  assert.equal((h.textOf(ranch).match(/已关闭/g) || []).length, 2);
  assert.match(h.textOf(ranch), /等待调度/);
  assert.doesNotMatch(h.textOf(ranch), /部分好友/);
  delete store.status.ranchNextChecks; await h.flush();
  assert.equal((h.textOf(ranch).match(/--:--:--/g) || []).length, 3, 'an old worker cannot supply ranch times');
});

test('牧场首页展示服务端礼包状态，查询失败可重试且不发起领取', async () => {
  const f = fixture(); await h.flush();
  const views = [];
  let status = 'claimed';
  f.read(async (_url, config) => {
    views.push(config.params.view);
    if (!status) throw new Error('商城暂时不可用');
    return { data: { ok: true, data: { ...state(), mallGift: { status } } } };
  });
  await f.store.refresh();
  assert.equal(f.store.mallGiftLabel, '今日已领取');
  status = '';
  await f.store.refresh();
  assert.equal(f.store.mallGiftLabel, '重新查询');
  status = 'ready';
  await f.store.refresh();
  assert.equal(f.store.mallGiftLabel, '今日可领取');
  assert.deepEqual(views, ['overview', 'overview', 'overview']);
  assert.deepEqual(f.posts, []);
});

test('每日礼包入口按账号读取五个罐头，确认后清除红点并显示回执', async () => {
  const f = fixture();
  await h.flush();
  f.read(async (url, config) => {
    assert.equal(url, '/api/ranch/state');
    assert.equal(config.headers['x-account-id'], 'account-a');
    assert.equal(config.params.view, 'mallGift');
    return giftState({ status: 'ready', reward: giftReward });
  });
  f.prepare(() => giftQuote('gift-quote'));
  f.operate(() => ({ data: { ok: true, data: { id: 'gift-quote', action: 'claimMallGift', outcome: 'confirmed', completed: 1,
    message: '操作已确认', rewards: [giftReward], snapshot: { ...state(), mallGift: { status: 'claimed' } } } } }));
  h.click(button(f.root, '每日礼包'));
  await h.flush();
  assert.match(h.textOf(f.root), /今日可领取/);
  assert.match(h.textOf(f.root), /无机罐头（1小时） × 5/);
  assert.equal(giftBadge(f.root), 1);
  h.click(button(f.root, '免费领取'));
  await h.flush();
  assert.deepEqual(f.posts.map(row => row.body), [{ action: 'claimMallGift', input: {} }]);
  assert.match(h.textOf(f.root), /预计获得：无机罐头（1小时） × 5/);
  h.click(button(f.root, '确认执行'));
  await h.flush();
  assert.deepEqual(f.posts.at(-1).body, { quoteId: 'gift-quote' });
  assert.match(h.textOf(f.root), /今日已领取/);
  assert.match(h.textOf(f.root), /已获得：无机罐头（1小时） × 5/);
  assert.equal(giftBadge(f.root), 0);
  assert.equal(button(f.root, '免费领取').props.disabled, true);

  const form = h.findAll(f.root, node => node.tag === 'form')[0];
  const option = h.findAll(form, node => node.tag === 'label' && h.textOf(node).trim() === '领取免费每日礼包')[0];
  assert.equal(f.store.automation.policy.mallGift, false);
  h.findAll(option, node => node.tag === 'input')[0].props['onUpdate:modelValue'](true);
  await h.flush();
  form.props.onSubmit({ preventDefault() {} });
  await h.flush();
  assert.equal(f.posts.at(-1).body.mallGift, true);
  assert.equal(f.posts.at(-1).body.buyEnabled, false);
});

test('每日礼包切换账号及卸载重进时忽略旧目录和确认，取消只释放当前确认', async () => {
  const f = fixture();
  await h.flush();
  const oldRead = h.deferred();
  const oldQuote = h.deferred();
  let status = 'unconfirmed';
  f.read(async (_url, config) => {
    if (config.params.view !== 'mallGift') return { data: { ok: true, data: state() } };
    if (config.headers['x-account-id'] === 'account-a') return oldRead.promise;
    return giftState(status === 'ready' ? { status, reward: giftReward } : { status });
  });
  h.click(button(f.root, '每日礼包'));
  await h.flush();
  f.mount('account-b');
  await h.flush();
  h.click(button(f.root, '每日礼包'));
  await h.flush();
  oldRead.resolve(giftState({ status: 'ready', reward: giftReward }));
  await h.flush();
  assert.match(h.textOf(f.root), /商城暂未返回完整的领取条件/);
  assert.doesNotMatch(h.textOf(f.root), /无机罐头/);
  assert.equal(giftBadge(f.root), 0);
  assert.equal(button(f.root, '免费领取').props.disabled, true);
  assert.deepEqual(f.posts, []);

  status = 'ready';
  h.click(button(f.root, '每日礼包'));
  await h.flush();
  f.prepare(() => oldQuote.promise);
  h.click(button(f.root, '免费领取'));
  await h.flush();
  h.render(null, f.root);
  f.mount('account-b');
  await h.flush();
  h.click(button(f.root, '每日礼包'));
  await h.flush();
  f.prepare(() => giftQuote('current-gift'));
  h.click(button(f.root, '免费领取'));
  await h.flush();
  oldQuote.resolve(giftQuote('old-gift'));
  await h.flush();
  assert.equal(f.store.quote.id, 'current-gift');
  assert.match(h.textOf(f.root), /预计获得：无机罐头（1小时） × 5/);
  h.click(button(f.root, '取消'));
  await h.flush();
  assert.equal(f.store.quote, null);
  assert.equal(giftBadge(f.root), 1);
  assert.deepEqual(cancellations(f).map(post => post.body), [{ quoteId: 'current-gift' }]);
  assert.equal(f.posts.filter(post => post.url.endsWith('/operate')).length, 0);
});

test('同账号礼包读取失败撤下旧资格，已确认回执与跨日视图分开显示', async () => {
  const f = fixture();
  await h.flush();
  const ready = giftState({ status: 'ready', reward: giftReward });
  f.read(() => ready);
  h.click(button(f.root, '每日礼包'));
  await h.flush();
  assert.equal(giftBadge(f.root), 1);
  f.read(() => ({ data: { ok: false, error: '商城读取失败' } }));
  h.click(button(f.root, '刷新牧场'));
  await h.flush();
  assert.match(h.textOf(f.root), /商城读取失败/);
  assert.doesNotMatch(h.textOf(f.root), /无机罐头/);
  assert.equal(giftBadge(f.root), 0);
  assert.equal(button(f.root, '免费领取').props.disabled, true);
  assert.deepEqual(f.posts, []);
  f.read(() => ready);
  h.click(button(f.root, '刷新牧场'));
  await h.flush();
  assert.equal(giftBadge(f.root), 1);
  f.prepare(() => giftQuote('gift-quote'));
  f.operate(() => ({ data: { ok: true, data: { id: 'gift-quote', action: 'claimMallGift', outcome: 'confirmed',
    completed: 1, rewards: [giftReward], snapshot: null, refreshRequired: true, message: '操作已确认，礼包日期已切换，请刷新' } } }));
  h.click(button(f.root, '免费领取'));
  await h.flush();
  h.click(button(f.root, '确认执行'));
  await h.flush();
  assert.equal(giftBadge(f.root), 0);
  assert.equal(button(f.root, '免费领取').props.disabled, true);
  assert.match(h.textOf(f.root), /已获得：无机罐头（1小时） × 5/);
  assert.match(h.textOf(f.root), /礼包日期已切换/);
  assert.deepEqual(f.posts.map(post => post.body), [{ action: 'claimMallGift', input: {} }, { quoteId: 'gift-quote' }]);
});

test('每日礼包的晚到领取结果不能覆盖重进后读到的状态', async () => {
  const f = fixture();
  await h.flush();
  const late = h.deferred();
  f.read(async () => giftState({ status: 'ready', reward: giftReward }));
  f.prepare(() => giftQuote('delayed-gift'));
  f.operate(() => late.promise);
  h.click(button(f.root, '每日礼包'));
  await h.flush();
  h.click(button(f.root, '免费领取'));
  await h.flush();
  h.click(button(f.root, '确认执行'));
  await h.flush();
  assert.equal(f.store.operating, true);
  h.render(null, f.root);
  f.read(async () => giftState({ status: 'unavailable' }));
  f.mount('account-b');
  await h.flush();
  h.click(button(f.root, '每日礼包'));
  await h.flush();
  late.resolve({ data: { ok: true, data: { id: 'delayed-gift', action: 'claimMallGift', outcome: 'confirmed',
    completed: 1, rewards: [giftReward], snapshot: { ...state(), mallGift: { status: 'claimed' } } } } });
  await h.flush();
  assert.match(h.textOf(f.root), /今日暂无可领礼包/);
  assert.doesNotMatch(h.textOf(f.root), /无机罐头/);
  assert.equal(f.store.result, null);
  assert.equal(giftBadge(f.root), 0);
  assert.equal(button(f.root, '免费领取').props.disabled, true);
  assert.deepEqual(f.posts.map(post => post.body), [{ action: 'claimMallGift', input: {} }, { quoteId: 'delayed-gift' }]);
});

test('friend ranch reads the selected account and uses the existing preview and confirmation flow', async () => {
  const f = fixture(); await h.flush();
  const reads = [];
  f.read(async (url, config) => {
    reads.push([url, config.headers['x-account-id'], config.params?.gid]);
    const data = url === '/api/ranch/friends' ? { friends: [{ gid: '73', name: '测试好友', ranchSummary: { canHelp: true, canSteal: true } }], knownOnly: false }
      : { host: '73', name: '测试好友', stealCount: 1, cleanCount: 1 };
    return { data: { ok: true, data } };
  });
  const section = h.findAll(f.root, node => node.tag === 'details'
    && h.findAll(node, child => child.tag === 'summary' && h.textOf(child).trim() === '好友牧场').length === 1)[0];
  section.props.onToggle({ currentTarget: { open: true } }); await h.flush();
  const select = h.findAll(section, node => node.props['aria-label'] === '选择好友牧场')[0];
  select.props.onChange({ target: { value: '73' } }); await h.flush();
  assert.deepEqual(reads, [['/api/ranch/friends', 'account-a', undefined], ['/api/ranch/friend', 'account-a', '73']]);
  assert.deepEqual(f.posts.map(({ url, config }) => [url, config.headers['x-account-id']]), [
    ['/api/ranch/friend-panel/open', 'account-a'],
  ]);
  h.click(button(section, '偷取产物')); await h.flush();
  assert.deepEqual(f.posts.at(-1).body, { action: 'stealFriend', input: { hostGid: '73' } });
  h.click(button(f.root, '确认执行')); await h.flush();
  assert.equal(f.posts.filter(row => row.url.endsWith('/operate')).length, 1);
  h.click(button(section, '帮好友清理')); await h.flush();
  assert.deepEqual(f.posts.at(-1).body, { action: 'cleanFriend', input: { hostGid: '73' } });
});

const cleanReceipt = (cleanReview = 'checking') => ({
  id: 'clean-review', action: 'cleanFriend', friendGid: '73', outcome: 'unknown', cleanReview,
  label: '帮好友清理牧场', rewards: [], completed: 0,
});

test('#80 panel reads the bound local receipt until all five shelves are checked without an acknowledgement', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  await h.flush();
  const partial = { id: 'yak-wool', action: 'stealFriend', label: '偷取好友牧场产物', friendGid: '73',
    outcome: 'partial', automatic: true, stealReview: 'checking', completed: 1, requested: 5,
    rewards: [{ id: '1070008', name: '牦牛毛', count: '1' }] };
  const final = { ...partial, outcome: 'reconciled', stealReview: undefined, message: '已自动核验 5 个货架，回执确认 1 项' };
  const reads = [];
  f.read(async (url, config) => {
    if (url.endsWith('/operation')) {
      reads.push([url, config.params.operationId, config.headers['x-account-id']]);
      return { data: { ok: true, data: final } };
    }
    return { data: { ok: true, data: { ...state(), lastOperation: partial } } };
  });
  await f.store.refresh();
  await h.flush();
  assert.match(h.textOf(f.root), /程序正在自动核验好友货架/);
  assert.equal(f.store.blocked, false);
  assert.equal(button(f.root, '已核对，允许继续'), undefined);
  assert.equal(await f.store.acknowledge(), false);
  t.mock.timers.tick(15000);
  await h.flush();
  assert.match(h.textOf(f.root), /好友货架已自动核验.*回执确认 1 项.*牦牛毛 × 1/s);
  await f.store.refresh(); // A cached older state must not undo the terminal local receipt.
  t.mock.timers.tick(600000);
  await h.flush();
  assert.equal(f.store.result.outcome, 'reconciled');
  assert.deepEqual(reads, [['/api/ranch/operation', 'yak-wool', 'account-a']]);
  assert.equal(f.posts.length, 0);
});

test('clean review polls only the local receipt a bounded number of times and can explicitly retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  await h.flush();
  const reads = [];
  let status = cleanReceipt();
  f.read(async (url, config) => {
    reads.push([url, config.params?.operationId]);
    if (url.endsWith('/clean-operation')) return { data: { ok: true, data: status } };
    return { data: { ok: true, data: { ...state(), lastOperation: status } } };
  });
  await f.store.refresh();
  await h.flush();
  assert.match(h.textOf(f.root), /程序正在核对清理结果/);
  assert.equal(button(f.root, '已核对，允许继续'), undefined);
  for (const delay of [15000, 30000, 60000, 120000, 240000, 900000]) {
    t.mock.timers.tick(delay);
    await h.flush();
  }
  const checks = reads.filter(([url]) => url.endsWith('/clean-operation'));
  assert.deepEqual(checks, Array.from({ length: 5 }, () => ['/api/ranch/clean-operation', 'clean-review']));
  assert.equal(reads.some(([url]) => url.endsWith('/friend')), false);
  status = cleanReceipt('deferred');
  h.click(button(f.root, '检查清理状态'));
  await h.flush();
  assert.match(h.textOf(f.root), /清理结果仍未知/);
  assert.equal(button(f.root, '已核对，允许继续'), undefined);
  h.render(null, f.root);
  t.mock.timers.tick(900000);
  await h.flush();
  assert.equal(reads.filter(([url]) => url.endsWith('/clean-operation')).length, 6);
});

test('deferred clean review leaves other work available and ignores late local status after switching accounts', async () => {
  const f = fixture();
  await h.flush();
  let status = cleanReceipt('deferred');
  let receipt = async () => ({ data: { ok: true, data: status } });
  let localReads = 0;
  f.read(async (url, config) => {
    if (url.endsWith('/clean-operation')) {
      localReads++;
      return receipt();
    }
    assert.equal(url.endsWith('/friend'), false);
    return { data: { ok: true, data: { ...state(), lastOperation: config.headers['x-account-id'] === 'account-a' ? status : null } } };
  });
  await f.store.refresh();
  await h.flush();
  assert.equal(f.store.blocked, false);
  assert.equal(await f.store.acknowledge(), false);
  assert.equal(button(f.root, '已核对，允许继续'), undefined);
  assert.equal(button(f.root, '刷新好友牧场'), undefined);

  h.render(null, f.root);
  f.mount('account-a');
  await h.flush();
  assert.match(h.textOf(f.root), /清理结果仍未知/);
  const late = h.deferred();
  receipt = () => late.promise;
  h.click(button(f.root, '检查清理状态'));
  await h.flush();
  assert.equal(button(f.root, '检查清理状态').props.disabled, true);
  f.mount('account-b');
  await h.flush();
  late.resolve({ data: { ok: true, data: { ...status, outcome: 'acknowledged', cleanReview: undefined } } });
  await h.flush();
  assert.equal(f.store.result, null);

  f.mount('account-a');
  await h.flush();
  assert.equal(f.store.result.outcome, 'unknown');
  receipt = async () => ({ data: { ok: false, error: '演示状态暂不可用' } });
  h.click(button(f.root, '检查清理状态'));
  await h.flush();
  const alerts = h.findAll(f.root, node => node.props.role === 'alert' && h.textOf(node) === '演示状态暂不可用');
  assert.equal(alerts.length, 1);
  assert.equal(f.store.error, '', 'local receipt failures stay with the cleanup status card');
  assert.equal(f.store.blocked, false);
  status = { ...status, outcome: 'acknowledged', cleanReview: undefined };
  receipt = async () => ({ data: { ok: true, data: status } });
  h.click(button(f.root, '检查清理状态'));
  await h.flush();
  assert.match(h.textOf(f.root), /已核对结果/);
  assert.equal(f.store.result.outcome, 'acknowledged');
  assert.equal(f.store.cleanOperationError, '');
  assert.equal(localReads, 3);
  assert.deepEqual(f.posts, []);
});

test('a lost clean admission offers cancellation only after the local receipt finds a prepared quote', async () => {
  const f = fixture();
  await h.flush();
  f.prepare(async () => quoteReply('clean-review', 60000));
  f.operate(async () => { throw new Error('synthetic lost admission'); });
  assert.equal(await f.store.prepare('cleanFriend', { hostGid: '73' }), true);
  await f.store.execute();
  await h.flush();
  assert.equal(button(f.root, '取消未发送的确认单'), undefined);
  f.read(async (url) => {
    assert.equal(url, '/api/ranch/clean-operation');
    return { data: { ok: true, data: cleanReceipt('not_admitted') } };
  });
  h.click(button(f.root, '检查清理状态'));
  await h.flush();
  f.acknowledge(async ({ operationId }) => ({
    data: { ok: true, data: { id: operationId, action: 'cleanFriend', outcome: 'not_sent' } },
  }));
  h.click(button(f.root, '取消未发送的确认单'));
  await h.flush();
  assert.equal(f.store.result.outcome, 'not_sent');
  assert.equal(f.store.blocked, false);
  assert.equal(f.posts.filter(post => post.url.endsWith('/operate')).length, 1);
});

test('ranch sale and friend switches are initially disabled and save as independent account options', async () => {
  const f = fixture();
  await h.flush();
  const form = h.findAll(f.root, node => node.tag === 'form')[0];
  const options = ['自动出售剩余可售产物', '自动偷取好友牧场产物', '自动帮好友清理牧场'];
  const inputs = options.map(text => h.findAll(form, node => node.tag === 'label' && h.textOf(node).trim() === text)
    .flatMap(label => h.findAll(label, node => node.tag === 'input'))[0]);
  assert.equal(f.store.automation.policy.sellProducts, false);
  assert.equal(f.store.automation.policy.friendSteal, false);
  assert.equal(f.store.automation.policy.friendClean, false);
  inputs[0].props['onUpdate:modelValue'](true);
  inputs[2].props['onUpdate:modelValue'](true);
  await h.flush();
  assert.match(h.textOf(form), /闪耀动物的货架产物/);
  assert.match(h.textOf(form), /闪耀成体/);
  form.props.onSubmit({ preventDefault() {} });
  await h.flush();
  const saved = f.posts.find(row => row.url.endsWith('/automation'));
  assert.equal(saved.config.headers['x-account-id'], 'account-a');
  assert.equal(saved.body.sellProducts, true);
  assert.equal(saved.body.friendSteal, false);
  assert.equal(saved.body.friendClean, true);
  assert.equal(saved.body.intervalMinutes, undefined);
  assert.doesNotMatch(h.textOf(form), /轮巡参考间隔|轮询间隔/);
});

test('refreshing observed friend production times preserves an unsaved ranch policy', async () => {
  const f = fixture({ friendSteal: true });
  await h.flush();
  assert.match(h.textOf(f.root), /尚未观察到/);
  const form = h.findAll(f.root, node => node.tag === 'form')[0];
  const option = h.findAll(form, node => node.tag === 'label' && h.textOf(node).trim() === '自动帮好友清理牧场')[0];
  h.findAll(option, node => node.tag === 'input')[0].props['onUpdate:modelValue'](true);
  const at = Date.parse('2026-12-10T12:00:00Z');
  f.maturities.push({ gid: '74', name: '牧友甲', at });
  h.click(button(f.root, '刷新复查时间'));
  await h.flush();
  assert.ok(h.textOf(f.root).includes('牧友甲'));
  assert.ok(h.textOf(f.root).includes(new Date(at).toLocaleString()));
  assert.equal(f.posts.length, 0);
  form.props.onSubmit({ preventDefault() {} });
  await h.flush();
  assert.equal(f.posts.at(-1).body.friendClean, true);
});

test('real ranch panel prepares then confirms once; free and paid automation preferences save for selected account', async () => {
  const f = fixture(); await h.flush(); assert.equal(f.posts.length, 0);
  h.click(button(f.root, '一键生产')); await h.flush();
  assert.equal(f.posts.length, 1); assert.equal(f.posts[0].url, '/api/ranch/prepare');
  assert.match(h.textOf(f.root), /无额外物品消耗/);
  h.click(button(f.root, '确认执行')); await h.flush();
  assert.equal(f.posts.filter(x => x.url.endsWith('/operate')).length, 1); assert.match(h.textOf(f.root), /操作已确认/);
  const form = h.findAll(f.root, x => x.tag === 'form')[0];
  const checkbox = h.findAll(form, x => x.tag === 'input' && x.props.type === 'checkbox')[0];
  checkbox.props['onUpdate:modelValue'](true); await h.vue.nextTick();
  form.props.onSubmit({ preventDefault() {} }); await h.flush();
  const saved = f.posts.find(x => x.url.endsWith('/automation'));
  assert.equal(saved.body.enabled, true); assert.equal(saved.body.buyEnabled, false);
  assert.equal(saved.config.headers['x-account-id'], 'account-a');
});
test('switch and unload discard stale reads and confirmations; failed refresh retains confirmed result and blocks actions', async () => {
  const f = fixture(); await h.flush(); const pending = h.deferred(); f.prepare(() => pending.promise);
  const preparing = f.store.prepare('produce', { all: true }); f.mount('account-b'); await h.flush();
  pending.resolve({ data: { ok: true, data: { id: 'old' } } }); await preparing;
  assert.equal(f.store.accountId, 'account-b'); assert.equal(f.store.quote, null);
  f.store.result = { outcome: 'confirmed', message: 'confirmed reward', rewards: [{ name: '果实', count: '2' }] };
  f.read(async () => { throw new Error('synthetic read failed'); }); await f.store.refresh(); await h.flush();
  assert.equal(f.store.result.outcome, 'confirmed'); assert.equal(f.store.blocked, true); assert.match(h.textOf(f.root), /果实/);
  const read = h.deferred(); f.read(() => read.promise); const request = f.store.refresh();
  h.render(null, f.root); read.resolve({ data: { ok: true, data: { ...state(), level: 99 } } }); await request;
  assert.notEqual(f.store.state.level, 99); assert.equal(f.store.quote, null);
});
test('placement selector visibly uses the same eligible default and edited destination as its quote', async () => {
  const f = fixture(); await h.flush();
  const ranch = id => ({ id, name: `栏舍${id}`, level: 1, active: true, ranch: { husbandryType: 1, count: 0, capacity: 4, animals: [], shelves: [], hazards: [] } });
  f.read(async () => ({ data: { ok: true, data: { ...state(), facilities: [ranch('11'), ranch('12')],
    cubs: [{ id: '60001', name: '鸡幼崽', count: '2', husbandryType: 1, locked: false }] } } }));
  await f.store.refresh(); await h.flush();
  const select = h.findAll(f.root, node => node.props['aria-label'] === '鸡幼崽放养栏舍')[0];
  assert.equal(select.props.value, '11'); assert.equal(f.posts.length, 0);
  select.props.onChange({ target: { value: '12' } }); await h.flush();
  h.click(button(f.root, '放养')); await h.flush();
  assert.equal(f.posts[0].body.input.ranchId, '12'); assert.equal(f.posts[0].url, '/api/ranch/prepare');
});

test('原有升级目标不自动扩张，按用户选中的机器与等级提交追加设施', async () => {
  const f = fixture({ upgradeEnabled: true, upgradeFacilityId: '11', upgradeTargetLevel: 2, upgradeDailyLimit: 6000 });
  await h.flush();
  f.read(async () => ({ data: { ok: true, data: { ...state(), facilities: [
    { id: '11', name: '窝', active: true, moduleType: 6, level: 1, maxLevel: 3 },
    { id: '22', name: '牧草机', active: true, moduleType: 8, level: 1, maxLevel: 4 },
  ] } } }));
  await f.store.refresh(); await h.flush();
  const form = h.findAll(f.root, node => node.tag === 'form')[0];
  const select = text => h.findAll(form, node => node.tag === 'label' && h.textOf(node).trim().startsWith(text))
    .flatMap(row => h.findAll(row, node => node.tag === 'select'));
  assert.equal(select('附加设施').length, 0);
  h.click(button(f.root, '添加升级设施')); await h.flush();
  select('附加设施')[0].props['onUpdate:modelValue']('22'); await h.flush();
  select('目标等级')[1].props['onUpdate:modelValue'](3); await h.flush();
  form.props.onSubmit({ preventDefault() {} }); await h.flush();
  const { upgradeFacilityId, upgradeAdditional, upgradeTargetLevel } = f.posts[0].body;
  assert.equal(upgradeFacilityId, '11');
  assert.equal(upgradeTargetLevel, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(upgradeAdditional)), [{ facilityId: '22', targetLevel: 3 }]);
});

test('自种牧草独立保存两条水位和购种上限，不默认开启金券供草', async () => {
  const f = fixture();
  await h.flush();
  const form = h.findAll(f.root, node => node.tag === 'form')[0];
  const input = label => h.findAll(form, node => node.tag === 'label' && h.textOf(node).trim() === label)
    .flatMap(row => h.findAll(row, node => node.tag === 'input'))[0];
  assert.equal(input('低于多少起种'), undefined);
  input('农场自种牧草并自动补草').props['onUpdate:modelValue'](true);
  await h.flush();
  input('低于多少起种').props['onUpdate:modelValue'](80);
  input('达到多少停种').props['onUpdate:modelValue'](160);
  input('最多同时种几块').props['onUpdate:modelValue'](3);
  input('每日购种金币上限').props['onUpdate:modelValue'](200);
  assert.match(h.textOf(form), /暂停用金券购买成品牧草/);
  form.props.onSubmit({ preventDefault() {} });
  await h.flush();
  const { smartFeed, growGrass, grassLow, grassTarget, grassMaxPlots, grassSeedDailyGold } = f.posts[0].body;
  assert.deepEqual([smartFeed, growGrass, grassLow, grassTarget, grassMaxPlots, grassSeedDailyGold], [false, true, 80, 160, 3, 200]);
});

test('集市货架按需读取，独立设置折扣、物品与目标币种，切号后清除', async () => {
  const f = fixture();
  await h.flush();
  const calls = [];
  f.read(async (_url, { params }) => {
    calls.push(params.view);
    return { data: { ok: true, data: { ...state(), market: { status: 'open', goods: [
      { id: '201', shelf: '特惠', price: { name: '便便', count: '7' }, reward: { id: '82110', name: '限时物品', count: '2' },
        terms: { remaining: '4', base: '10', price: '7', permitted: true }, held: 'unknown' },
    ] } } } };
  });
  const form = h.findAll(f.root, n => n.tag === 'form')[0];
  const input = text => h.findAll(form, n => n.tag === 'label' && h.textOf(n).trim() === text)
    .flatMap(label => h.findAll(label, n => n.tag === 'input'))[0];
  assert.equal(input('便便每日上限'), undefined);
  h.click(button(f.root, '查看本轮货架')); await h.flush();
  assert.deepEqual(calls, ['market']);
  assert.match(h.textOf(form), /限时物品.*7 便便.*剩余 4 份.*结果待核对/);
  input('集市自动兑换').props['onUpdate:modelValue'](true); await h.flush();
  input('最高折扣（折）').props['onUpdate:modelValue'](7.5);
  input('便便每日上限').props['onUpdate:modelValue'](25);
  input('限时物品').props['onUpdate:modelValue'](['82110']);
  form.props.onSubmit({ preventDefault() {} }); await h.flush();
  const { marketItemIds, marketDungLimit, marketDiscount, marketTicketLimit, marketPineLimit } = f.posts[0].body;
  assert.deepEqual([...marketItemIds], ['82110']);
  assert.deepEqual([marketDungLimit, marketDiscount, marketTicketLimit, marketPineLimit], [25, 75, 0, 0]);
  f.read(async () => ({ data: { ok: true, data: state() } }));
  f.mount('account-b'); await h.flush();
  assert.equal(f.store.optionShops['7'], undefined);
});

test('集市可以勾选本轮全部商品并填写三种货币的保留量', async () => {
  const f = fixture({ marketEnabled: true, marketDungLimit: 100 });
  await h.flush();
  const form = h.findAll(f.root, n => n.tag === 'form')[0];
  const input = name => h.findAll(form, n => n.tag === 'input' && n.props.name === name)[0];
  assert.equal(input('marketDungReserve'), undefined);
  input('marketAllGoods').props['onUpdate:modelValue'](true);
  await h.flush();
  input('marketDungReserve').props['onUpdate:modelValue'](25);
  input('marketTicketReserve').props['onUpdate:modelValue'](5);
  input('marketPineReserve').props['onUpdate:modelValue'](7);
  h.click(h.buttonsOf(form).find(node => h.textOf(node).trim() === '含原价，每件最多 99 份'));
  await h.flush();
  assert.equal(f.posts.length, 0);
  assert.match(h.textOf(form), /10 包含原价/);
  assert.doesNotMatch(h.textOf(form), /有机化肥\(1小时\)/);
  form.props.onSubmit({ preventDefault() {} });
  await h.flush();
  const policy = f.posts.at(-1).body;
  assert.equal(policy.marketAllGoods, true);
  assert.deepEqual([policy.marketDiscount, policy.marketPerItem, policy.marketDungLimit], [100, 99, 100]);
  assert.deepEqual([...policy.marketItemIds], []);
  assert.deepEqual([policy.marketDungReserve, policy.marketTicketReserve, policy.marketPineReserve], [25, 5, 7]);
});

test('automation opens the correct shop itself, joins inventory stacks and keeps future placement separate from buying', async () => {
  const f = fixture(); await h.flush();
  const calls = [];
  const room = (id, type, active) => ({ id, name: `栏舍${id}`, active, ranch: { husbandryType: type, count: 3, capacity: 3, animals: [], shelves: [], hazards: [] } });
  const cub = (id, count, locked = false) => ({ id, name: id === '60001' ? '鸡幼崽' : '鸭幼崽', count, locked, husbandryType: 1 });
  const stock = { ...state(), facilities: [room('11', 1, true), room('12', 2, true), room('13', 1, false)],
    currencies: [{ id: '1007', name: '金券', available: '45' }, { id: '1005', name: '金豆豆', available: '7' }],
    cubs: [cub('60001', '2'), cub('60001', '1'), cub('60001', '9', true)] };
  const card = (id, item, name, price, animal) => ({ id, available: true, reward: { id: item, name }, price: { id: price, name: '货币', count: '3' }, animal });
  f.read(async (_url, config) => {
    const { view, shopId } = config.params; calls.push([view, shopId]);
    const goods = shopId === '5' ? [card('71', '60002', '鸭幼崽', '1007', { husbandry_type: '窝' })] : [card('81', '7001', '牧草', '1005', null)];
    return { data: { ok: true, data: { ...stock, shop: view === 'shop' ? { shopId, goods } : null } } };
  });
  await f.store.refresh(); await h.flush();
  const form = () => h.findAll(f.root, n => n.tag === 'form')[0];
  const select = label => h.findAll(h.findAll(form(), n => n.tag === 'label' && h.textOf(n).trim().startsWith(label))[0], n => n.tag === 'select')[0];
  h.findAll(f.root, n => n.tag === 'details')[0].props.onToggle({ currentTarget: { open: true } });
  await h.flush();
  assert.deepEqual(calls, [['overview', '5'], ['shop', '5']]); assert.equal(f.store.view, 'animals');
  assert.match(h.textOf(select('放养幼崽')), /鸡幼崽 · 可用 3/);
  assert.match(h.textOf(select('放养幼崽')), /鸭幼崽 · 可用 0（补货后放养）/);
  select('放养幼崽').props.onChange({ target: { value: '60002' } }); await h.flush();
  assert.match(h.textOf(select('栏舍')), /栏舍11 · 3\/3（已满）/);
  assert.doesNotMatch(h.textOf(select('栏舍')), /栏舍12|栏舍13/);
  select('栏舍').props['onUpdate:modelValue']('11');
  select('商店').props.onChange({ target: { value: '6' } }); await h.flush();
  assert.match(h.textOf(select('商品')), /牧草/); assert.doesNotMatch(h.textOf(select('商品')), /鸭幼崽/);
  select('商品').props.onChange({ target: { value: '81' } }); await h.flush();
  assert.equal(f.posts.length, 0);
  form().props.onSubmit({ preventDefault() {} }); await h.flush();
  assert.deepEqual(f.posts.map(p => p.url), ['/api/ranch/automation']);
  const { cubId, ranchId, shopId, goodsId, currencyId, buyEnabled } = f.posts[0].body;
  assert.deepEqual({ cubId, ranchId, shopId, goodsId, currencyId, buyEnabled }, { cubId: '60002', ranchId: '11', shopId: '6', goodsId: '81', currencyId: '1005', buyEnabled: false });
});

test('集市按币种显示可用余额、独立额度与限购，查看和调整草稿不兑换', async () => {
  const f = fixture({ marketItemIds: ['80011', '80012'], marketPerItem: 5, marketDiscount: 100,
    marketDungLimit: 1000, marketPineLimit: 400 });
  await h.flush();
  const form = h.findAll(f.root, n => n.tag === 'form')[0];
  const toggle = h.findAll(form, n => n.tag === 'label' && h.textOf(n).trim() === '集市自动兑换')[0];
  h.findAll(toggle, n => n.tag === 'input')[0].props['onUpdate:modelValue'](true);
  const market = { status: 'open',
    wallets: [{ id: '7002', available: '76', expired: '0', locked: '0' }, { id: '1008', available: '9999' }],
    goods: [['7002', '80011', '3', '2'], ['7002', '80012', '12', '1'], ['1008', '80011', '750', '4']]
      .map(([currency, id, price, remaining], index) => ({ id: String(index), shelf: '特惠',
        price: { name: currency === '7002' ? '便便' : '松果', count: price },
        reward: { id, count: '1', name: '有机化肥' }, terms: { remaining, base: price, price, currency, permitted: true } })) };
  f.read(async () => ({ data: { ok: true, data: { ...state(), market } } }));
  await f.store.loadOptions('7', true);
  for (const expected of ['便便可用 76', '单项可兑 2 份', '单项可兑 1 份', '松果额度不足'])
    assert.ok(h.textOf(form).includes(expected), expected);
  const limit = h.findAll(form, n => n.tag === 'input' && n.props.name === 'marketDungLimit')[0];
  limit.props['onUpdate:modelValue'](0);
  await h.flush();
  assert.match(h.textOf(form), /未开通便便额度/);
  assert.doesNotMatch(h.textOf(form), /单项可兑 [12] 份/);
  assert.equal(f.posts.length, 0);
});

test('failed market refresh drops old prices but preserves selections, other shops and spending limits', async () => {
  const f = fixture({ marketItemIds: ['82110'], marketDungLimit: 8 });
  await h.flush();
  const form = h.findAll(f.root, n => n.tag === 'form')[0];
  const toggle = h.findAll(form, n => n.tag === 'label' && h.textOf(n).trim() === '集市自动兑换')[0];
  const input = h.findAll(toggle, n => n.tag === 'input')[0];
  const market = { status: 'open', goods: [
    { id: '201', shelf: '特惠', price: { name: '便便', count: '7' }, reward: { id: '82110', name: '限时物品', count: '2' },
      terms: { remaining: '4', base: '10', price: '7', permitted: true } },
  ] };
  f.read(async () => ({ data: { ok: true, data: { ...state(), shop: { shopId: '5', goods: [] } } } }));
  await f.store.loadOptions('5');
  input.props['onUpdate:modelValue'](true);
  const fetch = () => f.read(async () => ({ data: { ok: true, data: { ...state(), market } } }));
  for (const failure of [async () => { throw new Error('读取失败'); }, async () => ({ data: { ok: true, data: state() } })]) {
    fetch();
    await f.store.loadOptions('7', true);
    assert.match(h.textOf(form), /限时物品.*7 便便/);
    f.read(failure);
    await f.store.loadOptions('7', true);
    assert.equal(f.store.optionShops['7'], undefined);
    assert.equal(f.store.optionShops['5'].shopId, '5');
    assert.doesNotMatch(h.textOf(form), /7 便便/);
    assert.match(h.textOf(form), /已选物品（本轮未上架）/);
    assert.doesNotMatch(h.textOf(form), /82110/);
    assert.ok(f.store.optionError);
  }
  assert.equal(f.posts.length, 0);
  form.props.onSubmit({ preventDefault() {} });
  await h.flush();
  const policy = f.posts.at(-1).body;
  assert.deepEqual([...policy.marketItemIds], ['82110']);
  assert.equal(policy.marketDungLimit, 8);
  assert.equal(policy.enabled, false);
});

test('enabling exchange previews the shelf without enabling automation or spending, and counts unlocked giant cubs', async () => {
  const f = fixture({ stockCoop: true });
  await h.flush();
  const calls = [];
  const giant = { id: '65002', giantCub: true, name: '巨大鸭幼崽', husbandryType: 1, count: '3' };
  f.read(async (_url, { params }) => {
    calls.push(params.view);
    return { data: { ok: true, data: { ...state(), market: { status: 'closed', goods: [] },
      cubs: [giant, { ...giant, locked: true }, { ...giant, id: '75001', husbandryType: 2, count: '4' },
        { ...giant, id: '60002', giantCub: undefined }] } } };
  });
  const form = h.findAll(f.root, n => n.tag === 'form')[0];
  const toggle = h.findAll(form, n => n.tag === 'label' && h.textOf(n).trim() === '集市自动兑换')[0];
  const input = h.findAll(toggle, n => n.tag === 'input')[0];
  input.props['onUpdate:modelValue'](true);
  input.props.onChange({ target: { checked: true } });
  await h.flush();
  assert.deepEqual(calls, ['market']);
  assert.match(h.textOf(form), /集市未开放/);
  assert.match(h.textOf(form), /未锁定的巨大幼崽.*窝 3.*棚 4/);
  assert.match(h.textOf(form), /勾选物品.*每日上限/);
  assert.equal(f.posts.length, 0);
  input.props['onUpdate:modelValue'](false);
  input.props.onChange({ target: { checked: false } });
  await h.flush();
  assert.deepEqual(calls, ['market']);
});

test('catalogue failures are retryable and a previous account cannot populate current choices', async () => {
  const f = fixture(); await h.flush();
  const pending = h.deferred();
  f.read(async () => pending.promise);
  const loading = f.store.loadOptions('5'); await h.flush();
  f.read(async () => ({ data: { ok: true, data: state() } })); f.mount('account-b'); await h.flush();
  pending.resolve({ data: { ok: true, data: { ...state(), shop: { shopId: '5', goods: [{ id: 'old' }] } } } });
  await loading; assert.deepEqual(Object.keys(f.store.optionShops), []);
  f.read(async () => { throw new Error('牧场暂忙'); }); await f.store.loadOptions('5');
  assert.match(f.store.optionError, /牧场暂忙/); assert.equal(f.store.loadingOptions, false);
  f.read(async () => ({ data: { ok: true, data: { ...state(), shop: { shopId: '5', goods: [] } } } }));
  await f.store.loadOptions('5', true); assert.equal(f.store.optionError, ''); assert.deepEqual(f.store.optionShops['5'].goods, []);
  assert.equal(f.posts.length, 0);
});

function quoteReply(id, validForMs, price = '2') {
  return { data: { ok: true, data: { id, action: 'buy', label: '购买幼崽', count: 1,
    costItems: [{ name: '金券', count: price }], expectedRewards: [{ name: '鸡', count: '1' }],
    expiresAt: Date.now() - 3600000, validForMs } } };
}
const budgetError = '本轮请求预算不足，已为农场与场景恢复保留额度';
const budgetDenied = proof => ({ data: { ok: false, code: 'RANCH_BUDGET_BUSY', error: budgetError, ...proof } });
const confirmedQuote = { operationNotSent: true, quoteId: 'original' };
const economicIntent = { shopId: '5', goodsId: '71', count: 1 };
const operates = f => f.posts.filter(p => p.url.endsWith('/operate')).map(p => p.body.quoteId);

async function budgetFixture(validForMs = 60000) {
  const f = fixture(); await h.flush();
  f.prepare(async () => quoteReply('original', validForMs));
  await f.store.prepare('buy', economicIntent); await h.flush();
  return f;
}
test('a proven budget refusal preserves the confirmation until an explicit click sends once', async () => {
  const f = await budgetFixture();
  let writes = 0;
  f.operate(async () => budgetDenied(confirmedQuote));
  h.click(button(f.root, '确认执行')); await h.flush();
  await h.flush();
  assert.equal(f.store.result.outcome, 'not_sent');
  assert.equal(f.store.blocked, false);
  assert.match(h.textOf(f.root), /操作未发出/);
  assert.ok(h.textOf(f.root).includes(budgetError));
  const dialog = h.findAll(f.root, node => node.props.role === 'dialog')[0];
  assert.ok(dialog, 'the original confirmation remains open');
  assert.ok(h.textOf(dialog).includes(budgetError), 'the refusal is visible inside the confirmation');
  assert.match(h.textOf(dialog), /操作未发出/);
  assert.match(h.textOf(dialog), /金券 × 2/);
  assert.deepEqual(f.store.quote.intent, { action: 'buy', input: economicIntent });
  assert.deepEqual(operates(f), ['original']);
  assert.equal(f.posts.length, 2);
  assert.equal(writes, 0);
  const reply = h.deferred();
  f.operate(() => { writes++; return reply.promise; });
  const confirm = button(f.root, '确认执行');
  h.click(confirm); h.click(confirm); await h.flush();
  assert.equal(writes, 1);
  reply.resolve({ data: { ok: true, data: { outcome: 'confirmed', snapshot: state() } } }); await h.flush();
  assert.deepEqual(operates(f), ['original', 'original']);
  assert.match(h.textOf(f.root), /操作已确认/);
});
test('expiry while waiting for a budget rejection permits only a fresh quote before another execute', async () => {
  const f = await budgetFixture(500);
  const pending = h.deferred();
  const deadline = f.store.quote.deadline;
  f.operate(() => pending.promise);
  h.click(button(f.root, '确认执行'));
  assert.deepEqual(operates(f), ['original']);
  await new Promise(resolve => setTimeout(resolve, Math.max(0, deadline - performance.now()) + 10));
  pending.resolve(budgetDenied(confirmedQuote)); await h.flush();
  assert.equal(f.store.result.outcome, 'not_sent');
  assert.ok(button(f.root, '重新核对'));
  f.prepare(async () => quoteReply('fresh', 60000, '4'));
  h.click(button(f.root, '重新核对')); await h.flush();
  assert.deepEqual(operates(f), ['original']);
  assert.deepEqual(f.posts.at(-1).body.input, economicIntent);
  assert.match(h.textOf(f.root), /金券 × 4/);
  assert.equal(f.store.quote.notSentMessage, undefined, 'a new quote clears the previous refusal');
  f.operate(async () => ({ data: { ok: true, data: { outcome: 'confirmed', snapshot: state() } } }));
  h.click(button(f.root, '确认执行')); await h.flush();
  assert.deepEqual(operates(f), ['original', 'fresh']);
});
for (const [scenario, invalidate] of [
  ['account switch', f => f.mount('account-b')],
  ['unmount and reentry', f => { h.render(null, f.root); f.mount('account-a'); }],
  ['confirmation sequence change', f => f.store.closeQuote()],
]) {
  test(`late budget refusal cannot restore a confirmation after ${scenario}`, async () => {
    const f = await budgetFixture();
    const pending = h.deferred();
    f.operate(() => pending.promise);
    h.click(button(f.root, '确认执行')); invalidate(f); await h.flush();
    pending.resolve(budgetDenied(confirmedQuote)); await h.flush();
    assert.equal(f.store.quote, null);
    if (scenario === 'unmount and reentry') {
      await f.store.refresh();
      assert.equal(f.store.result, null, 'fresh read can settle the old request after a proven no-send rejection');
    }
    else assert.equal(f.store.result?.outcome, undefined);
    assert.equal(button(f.root, '确认执行'), undefined);
    assert.deepEqual(operates(f), ['original']);
    assert.equal(f.posts.length, 2);
  });
}
for (const [scenario, reject] of [
  ['legacy budget rejection', () => budgetDenied({})],
  ['mismatched quote', () => budgetDenied({ ...confirmedQuote, quoteId: 'another' })],
  ['scene recovery failure', () => budgetDenied({ ...confirmedQuote, sceneRecoveryRequired: true })],
  ['transport timeout', () => { throw new Error('synthetic timeout'); }],
]) {
  test(`${scenario} keeps the operation unknown and blocks replay after reentry`, async () => {
    const f = await budgetFixture(); f.operate(reject);
    h.click(button(f.root, '确认执行')); await h.flush();
    assert.equal(f.store.quote, null);
    assert.equal(f.store.result?.outcome, 'unknown');
    h.render(null, f.root); f.mount('account-a'); await h.flush();
    assert.equal(f.store.result?.outcome, 'unknown');
    assert.equal(f.store.blocked, true);
    f.read(async () => ({ data: { ok: true, data: { ...state(), lastOperation: { id: 'previous', outcome: 'confirmed' } } } }));
    await f.store.refresh();
    assert.equal(f.store.result.id, 'original');
    assert.equal(f.store.result.outcome, 'unknown');
    assert.equal(await f.store.prepare('buy', economicIntent), false);
    assert.equal(await f.store.execute(), false);
    assert.deepEqual(operates(f), ['original']);
    assert.equal(f.posts.length, 2);
  });
}
test('explicit acknowledgement clears a lost admission only after the server cancels its prepared quote', async () => {
  const f = await budgetFixture(); f.operate(() => budgetDenied({}));
  h.click(button(f.root, '确认执行')); await h.flush();
  await f.store.refresh(); await h.flush();
  assert.equal(f.store.uncertain, true);
  f.acknowledge(async body => ({ data: { ok: true, data: { id: body.operationId, outcome: 'not_sent', message: '已取消尚未发送的操作' } } }));
  h.click(button(f.root, '已核对，允许继续')); await h.flush();
  assert.equal(f.posts.at(-1).url, '/api/ranch/acknowledge');
  assert.deepEqual(f.posts.at(-1).body, { operationId: 'original' });
  assert.equal(f.store.result.outcome, 'not_sent');
  assert.equal(f.store.uncertain, false);
  assert.equal(f.store.quote, null);
  assert.deepEqual(operates(f), ['original']);
  assert.equal(f.store.blocked, false);
});
test('duplicate old acknowledgements cannot clear the next unknown operation or its reentry state', async () => {
  const f = await budgetFixture();
  f.operate(async () => { throw new Error('synthetic transport interruption'); });
  await f.store.execute();
  const replies = [];
  f.acknowledge(body => {
    const reply = h.deferred(); replies.push({ body, reply }); return reply.promise;
  });
  const first = f.store.acknowledge();
  const second = f.store.acknowledge();
  replies[0].reply.resolve({ data: { ok: true, data: { id: 'original', outcome: 'not_sent' } } });
  await first;
  f.prepare(async () => quoteReply('next-unknown', 60000));
  await f.store.prepare('buy', economicIntent);
  await f.store.execute();
  for (const pending of replies.slice(1)) pending.reply.resolve({ data: { ok: true, data: { id: 'original', outcome: 'not_sent' } } });
  await second; await h.flush();
  assert.equal(replies.length, 1, 'only one acknowledgement may be in flight');
  assert.equal(f.store.result.id, 'next-unknown');
  assert.equal(f.store.result.outcome, 'unknown');
  assert.equal(f.store.blocked, true);
  h.render(null, f.root); f.mount('account-a'); await h.flush();
  assert.equal(f.store.result.id, 'next-unknown');
  assert.equal(f.store.result.outcome, 'unknown');
  assert.equal(f.store.blocked, true);
  assert.deepEqual(operates(f), ['original', 'next-unknown']);
});
test('acknowledgement busy state disables the button and blocks reads and new intents', async () => {
  const f = await budgetFixture(); f.operate(() => budgetDenied({}));
  await f.store.execute(); await h.flush();
  const replies = [];
  f.acknowledge(() => { const pending = h.deferred(); replies.push(pending); return pending.promise; });
  const action = button(f.root, '已核对，允许继续');
  h.click(action); h.click(action); await h.flush();
  const busy = f.store.acknowledging;
  const disabled = button(f.root, '已核对，允许继续')?.props.disabled;
  const read = await f.store.refresh();
  const prepare = await f.store.prepare('buy', economicIntent);
  const execute = await f.store.execute();
  for (const reply of replies) reply.resolve({ data: { ok: true, data: { id: 'original', outcome: 'not_sent' } } });
  await h.flush();
  assert.equal(busy, true); assert.equal(disabled, true);
  assert.equal(read, false); assert.equal(prepare, false); assert.equal(execute, false);
  assert.equal(replies.length, 1);
  assert.equal(f.store.acknowledging, false);
  assert.deepEqual(operates(f), ['original']);
});
test('old acknowledgement completion after an account switch cannot release the new acknowledgement', async () => {
  const f = await budgetFixture();
  f.operate(async () => { throw new Error('synthetic transport interruption'); });
  await f.store.execute();
  const oldReply = h.deferred(); const newReply = h.deferred();
  f.acknowledge(body => body.operationId === 'original' ? oldReply.promise : newReply.promise);
  const old = f.store.acknowledge();
  f.mount('account-b'); await h.flush();
  f.prepare(async () => quoteReply('account-b-unknown', 60000));
  await f.store.prepare('buy', economicIntent); await f.store.execute();
  const current = f.store.acknowledge();
  oldReply.resolve({ data: { ok: true, data: { id: 'original', outcome: 'not_sent' } } });
  await old;
  const stillBusy = f.store.acknowledging;
  const currentId = f.store.result.id;
  newReply.resolve({ data: { ok: true, data: { id: 'account-b-unknown', outcome: 'not_sent' } } });
  await current;
  assert.equal(stillBusy, true);
  assert.equal(currentId, 'account-b-unknown');
  assert.equal(f.store.accountId, 'account-b');
  assert.equal(f.store.result.id, 'account-b-unknown');
  assert.equal(f.store.result.outcome, 'not_sent');
  assert.equal(f.store.acknowledging, false);
});
for (const reply of [null, { id: 'different', outcome: 'not_sent' }, { id: 'original', outcome: 'confirmed' }]) {
  test(`invalid acknowledgement ${JSON.stringify(reply)} keeps the current unknown and allows explicit recovery`, async () => {
    const f = await budgetFixture(); f.operate(() => budgetDenied({}));
    await f.store.execute();
    f.acknowledge(async () => ({ data: { ok: true, data: reply } }));
    const invalid = await f.store.acknowledge();
    assert.equal(invalid, false);
    assert.equal(f.store.result.id, 'original'); assert.equal(f.store.result.outcome, 'unknown');
    assert.equal(f.store.acknowledging, false); assert.equal(f.store.blocked, true);
    f.acknowledge(async () => ({ data: { ok: true, data: { id: 'original', outcome: 'not_sent' } } }));
    assert.equal(await f.store.acknowledge(), true);
    assert.deepEqual(operates(f), ['original']);
  });
}
test('an acknowledgement failure preserves unknown and a later explicit retry can succeed', async () => {
  const f = await budgetFixture(); f.operate(() => budgetDenied({}));
  await f.store.execute();
  f.acknowledge(async () => { throw new Error('synthetic acknowledgement interruption'); });
  assert.equal(await f.store.acknowledge(), false);
  assert.equal(f.store.result.outcome, 'unknown'); assert.equal(f.store.acknowledging, false);
  f.acknowledge(async () => ({ data: { ok: true, data: { id: 'original', outcome: 'not_sent' } } }));
  assert.equal(await f.store.acknowledge(), true);
  assert.equal(f.posts.filter(post => post.url.endsWith('/acknowledge')).length, 2);
  assert.deepEqual(operates(f), ['original']);
});
test('a fresh observed result can settle an unknown operation for the same confirmation', async () => {
  const f = await budgetFixture();
  f.operate(async () => { throw new Error('synthetic timeout'); });
  h.click(button(f.root, '确认执行')); await h.flush();
  assert.equal(f.store.result.outcome, 'unknown');
  f.read(async () => ({ data: { ok: true, data: { ...state(), lastOperation: { id: 'original', outcome: 'confirmed' } } } }));
  await f.store.refresh(); await h.flush();
  assert.match(h.textOf(f.root), /操作已确认/);
  assert.equal(f.store.blocked, false);
  assert.deepEqual(operates(f), ['original']);
});
test('a fresh ranch confirmation works when the browser wall clock is ahead of the game clock', async () => {
  const f = fixture(); await h.flush(); f.prepare(async () => quoteReply('original', 55000));
  await f.store.prepare('buy', { shopId: '5', goodsId: '71', count: 1 }); await h.flush();
  h.click(button(f.root, '确认执行')); await h.flush();
  assert.deepEqual(f.posts.filter(p => p.url.endsWith('/operate')).map(p => p.body.quoteId), ['original']);
  assert.match(h.textOf(f.root), /操作已确认/);
});
test('expired ranch quote renews the original selection and shows the new price before any write', async () => {
  const f = fixture(); await h.flush(); let round = 0;
  f.prepare(async () => ++round === 1 ? quoteReply('old', 0, '2') : quoteReply('fresh', 55000, '4'));
  const input = { shopId: '5', goodsId: '71', count: 1 };
  await f.store.prepare('buy', input); input.count = 9; await h.flush();
  assert.ok(button(f.root, '重新核对')); h.click(button(f.root, '重新核对')); await h.flush();
  assert.equal(f.posts.filter(p => p.url.endsWith('/operate')).length, 0);
  assert.equal(f.posts.filter(p => p.url.endsWith('/prepare')).at(-1).body.input.count, 1);
  assert.match(h.textOf(f.root), /金券 × 4/);
  h.click(button(f.root, '确认执行')); await h.flush();
  assert.deepEqual(f.posts.filter(p => p.url.endsWith('/operate')).map(p => p.body.quoteId), ['fresh']);
});
test('server expiry offers a fresh review; a lost execute reply is never renewed', async () => {
  const f = fixture(); await h.flush(); let seq = 0; f.prepare(async () => quoteReply(`quote-${++seq}`, 60000));
  f.operate(async () => { throw Object.assign(new Error('expired'), { response: { data: { ok: false, code: 'RANCH_QUOTE_EXPIRED', error: '确认已到期' } } }); });
  await f.store.prepare('buy', { shopId: '5', goodsId: '71', count: 1 }); await f.store.execute(); await h.flush();
  assert.equal(f.store.uncertain, false); assert.ok(button(f.root, '重新核对'));
  assert.equal(await f.store.execute(), false, 'renewing a quote does not report a confirmed operation'); await h.flush();
  f.operate(async () => { throw new Error('synthetic timeout'); });
  await f.store.execute(); await h.flush();
  assert.equal(f.store.result.outcome, 'unknown'); assert.equal(f.store.quote, null);
  assert.equal(await f.store.prepare('buy', { count: 1 }), false);
  assert.equal(f.posts.filter(p => p.url.endsWith('/prepare')).length, 2);
});
test('changing account while renewing a ranch quote discards late confirmation', async () => {
  const f = fixture(); await h.flush(); f.prepare(async () => quoteReply('old', 0));
  await f.store.prepare('buy', { count: 1 }); await h.flush();
  const wait = h.deferred(); f.prepare(() => wait.promise);
  h.click(button(f.root, '重新核对')); f.mount('account-b'); await h.flush();
  wait.resolve(quoteReply('foreign', 60000)); await h.flush();
  assert.equal(f.store.quote, null); assert.equal(f.posts.filter(p => p.url.endsWith('/operate')).length, 0);
});

test('nest task opens its facility without spending and only a separate confirmation starts the upgrade', async () => {
  const f = fixture(); await h.flush();
  const nest = { id: '41', moduleType: 6, name: '窝', active: true, capacity: 3, level: 1,
    upgrade: { status: 'available', nextLevel: 2, nextCapacity: 4, requiredLevel: 8, durationSec: 10, canStart: true,
      costs: [{ id: '1007', name: '金券', count: '14000' }] } };
  const task = { desc: '窝升级至2级', id: '300018', upgradeFacilityModuleType: 6, upgradeFacilityLevel: 2,
    progress: '1', total: '2', unlocked: true, claimed: false, canClaim: false, rewards: [] };
  const stock = { ...state(), level: 9, facilities: [nest], currencies: [{ id: '1007', name: '金券', available: '5709', total: '5709' }] };
  f.read(async (_, config) => ({ data: { ok: true, data: { ...stock, tasks: config.params.view === 'tasks' ? [task] : null } } }));
  h.click(button(f.root, '牧场任务')); await h.flush();
  h.click(button(f.root, '前往窝升级')); await h.flush();
  assert.equal(f.store.view, 'animals'); assert.equal(f.posts.length, 0);
  assert.match(h.textOf(f.root), /还差 8291/); assert.match(h.textOf(f.root), /容量 3 → 4/);
  f.prepare(async () => ({ data: { ok: false, code: 'RANCH_INSUFFICIENT_BALANCE', error: '金券不足，升级还差 8291' } }));
  h.click(button(f.root, '升级至 2 级')); await h.flush();
  assert.equal(f.store.quote, null); assert.match(h.textOf(f.root), /金券不足/);
  f.prepare(async () => quoteReply('nest-quote', 60000, '13800'));
  h.click(button(f.root, '升级至 2 级')); await h.flush();
  assert.equal(f.posts.length, 2);
  for (const post of f.posts) assert.deepEqual(post.body, { action: 'upgrade', input: { facilityId: '41' } });
  assert.match(h.textOf(f.root), /金券 × 13800/);
  f.operate(async () => ({ data: { ok: true, data: { outcome: 'confirmed', message: '已开始升级',
    snapshot: { ...stock, serverTime: 1800000000000, facilities: [{ ...nest, upgrade: { ...nest.upgrade, canStart: false, status: 'in_progress', endTimeMs: 1800000010000 } }] } } } }));
  h.click(button(f.root, '确认执行')); await h.flush();
  assert.match(h.textOf(f.root), /正在升级至 2 级/); assert.equal(button(f.root, '完成升级'), undefined);
  f.read(async () => ({ data: { ok: true, data: { ...stock, facilities: [{ ...nest, upgrade: { ...nest.upgrade, canStart: false, canComplete: true, status: 'ready' } }] } } }));
  h.click(button(f.root, '刷新牧场')); await h.flush();
  h.click(button(f.root, '完成升级')); await h.flush();
  assert.deepEqual(f.posts.at(-1).body, { action: 'completeUpgrade', input: { facilityId: '41' } });
  assert.deepEqual(f.posts.filter(p => p.url.endsWith('/operate')).map(p => p.body.quoteId), ['nest-quote']);
});

test('stocking settings save either type without a budget and keep manual limits optional', async () => {
  const f = fixture();
  await h.flush();
  const form = h.findAll(f.root, node => node.tag === 'form')[0];
  const field = (label) => {
    const element = h.findAll(form, node => node.tag === 'label' && h.textOf(node).trim() === label)[0];
    return element && h.findAll(element, node => node.tag === 'input')[0];
  };
  assert.match(h.textOf(form), /先放养背包里匹配的普通幼崽/);
  assert.match(h.textOf(form), /栏舍已满、未解锁或状态不明时暂停补齐/);
  function set(label, value) {
    field(label).props['onUpdate:modelValue'](value);
  }
  set('启用牧场自动化', true);
  set('补齐棚', true);
  await h.flush();
  assert.equal(field('每日最多放养'), undefined);
  assert.equal(field('每日最多花费'), undefined);
  assert.equal(field('手动设置补齐额度').props.checked, false);
  form.props.onSubmit({ preventDefault() {} });
  await h.flush();
  const live = require('../src/services/ranch-policy').normalizePolicy(f.posts[0].body);
  assert.equal(live.stockBudgetMode, 'live');
  assert.equal(live.stockCoop, false);
  assert.equal(live.stockShed, true);
  assert.equal(live.buyMissingCubs, true);
  assert.equal(live.buyEnabled, false);
  assert.equal(live.cubDailyLimit, 0);
  assert.equal(live.currencyDailyLimit, 0);

  set('补齐棚', false);
  set('补齐窝', true);
  field('手动设置补齐额度').props.onChange({ target: { checked: true } });
  await h.flush();
  assert.equal(field('每日最多放养').props.min, 1);
  assert.equal(field('每日最多花费').props.min, 1);
  set('每日最多放养', 3);
  set('每日最多花费', 25);
  form.props.onSubmit({ preventDefault() {} });
  await h.flush();
  const manual = require('../src/services/ranch-policy').normalizePolicy(f.posts[1].body);
  assert.equal(manual.stockBudgetMode, 'manual');
  assert.equal(manual.stockCoop, true);
  assert.equal(manual.stockShed, false);
  assert.equal(manual.cubDailyLimit, 3);
  assert.equal(manual.currencyDailyLimit, 25);
});

test('switching ranch accounts discards unsaved stocking and smart feed changes', async () => {
  const f = fixture();
  await h.flush();
  const toggle = () => {
    const label = h.findAll(f.root, node => node.tag === 'label' && h.textOf(node).trim() === '补齐窝')[0];
    return h.findAll(label, node => node.tag === 'input')[0];
  };
  toggle().props['onUpdate:modelValue'](true);
  h.findAll(f.root, node => node.tag === 'input' && node.props.name === 'smartFeed')[0].props['onUpdate:modelValue'](true);
  await h.flush();
  f.mount('account-b');
  await h.flush();
  const form = h.findAll(f.root, node => node.tag === 'form')[0];
  form.props.onSubmit({ preventDefault() {} });
  await h.flush();
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0].config.headers['x-account-id'], 'account-b');
  assert.equal(f.posts[0].body.stockCoop, false);
  assert.equal(f.posts[0].body.smartFeed, false);
  assert.equal(f.posts[0].body.stockBudgetMode, 'live');
});

test('smart stock takes over both fixed cub rules before the catalogue loads, and releases only the chosen type', async () => {
  const f = fixture({ enabled: false, placeEnabled: true, cubId: '60002', ranchId: '11', cubDailyLimit: 3,
    buyEnabled: true, shopId: '5', goodsId: '10008', currencyDailyLimit: 200 });
  await h.flush();
  const form = h.findAll(f.root, node => node.tag === 'form')[0];
  const field = label => {
    const entry = h.findAll(form, node => node.tag === 'label' && h.textOf(node).trim() === label)[0];
    return entry && h.findAll(entry, node => node.tag === 'input')[0];
  };
  assert.match(h.textOf(form), /开启补栏时会同时启用牧场自动化/);
  field('智能补栏').props.onChange({ target: { checked: true } });
  await h.flush();
  assert.match(h.textOf(form), /已接管窝，.*指定放养规则暂停/);
  assert.match(h.textOf(form), /已接管棚，.*指定幼崽购买规则暂停/);
  assert.equal(field('每日最多放养'), undefined);
  assert.equal(field('每日最多花费'), undefined);
  field('库存不足时补购幼崽').props['onUpdate:modelValue'](false);
  await h.flush();
  assert.match(h.textOf(form), /只用库存/);
  assert.match(h.textOf(form), /指定幼崽购买规则暂停/);
  form.props.onSubmit({ preventDefault() {} }); await h.flush();
  const policy = f.posts.at(-1).body;
  assert.deepEqual([policy.enabled, policy.stockCoop, policy.stockShed, policy.buyMissingCubs], [true, true, true, false]);
  assert.deepEqual([policy.placeEnabled, policy.cubId, policy.ranchId, policy.buyEnabled, policy.goodsId], [true, '60002', '11', true, '10008']);
  field('补齐棚').props['onUpdate:modelValue'](false); await h.flush();
  assert.match(h.textOf(form), /当前仅管理窝/);
  assert.doesNotMatch(h.textOf(form), /指定幼崽购买规则暂停/);
  assert.ok(field('每日最多花费'));
  assert.equal(field('每日最多放养'), undefined);
  field('智能补栏').props.onChange({ target: { checked: false } }); await h.flush();
  assert.ok(field('每日最多放养'));
  assert.doesNotMatch(h.textOf(form), /规则暂停/);
});

test('smart feed uses a boolean and parks only the stock-grass and matching pasture-purchase rules', async () => {
  const f = fixture({ enabled: true, grassEnabled: true, grassDailyLimit: 30, grassReserve: 5,
    buyEnabled: true, shopId: '6', goodsId: '10001', purchaseCount: 4, currencyDailyLimit: 12 });
  await h.flush();
  const form = h.findAll(f.root, node => node.tag === 'form')[0];
  const control = (label, tag = 'input') => {
    const field = h.findAll(form, node => node.tag === 'label' && h.textOf(node).trim().startsWith(label))[0];
    return h.findAll(field, node => node.tag === tag)[0];
  };
  const set = (label, value) => control(label).props['onUpdate:modelValue'](value);

  assert.equal(control('智能供草').props.role, 'switch');
  assert.equal(control('每日最多使用').props.required, true);
  assert.equal(control('单次购买数量').props.required, true);
  assert.equal(control('每日最多花费').props.required, true);

  set('智能供草', true);
  await h.flush();
  assert.match(h.textOf(form), /每台牧草机.*填 0 表示用空再补.*20 份或更少就补满.*库存不足.*金券补购.*额度不足时先投喂已有的牧草/);
  assert.equal(control('余草不超过多少份时补满').props.min, '0');
  set('余草不超过多少份时补满', 20);
  assert.match(h.textOf(form), /库存补草规则暂停，指定购买牧草也会暂停/);
  assert.match(h.textOf(form), /指定牧草购买暂停/);
  for (const label of ['每日最多使用', '至少保留牧草', '单次购买数量', '每日最多花费', '至少保留货币']) {
    assert.equal(control(label).props.required, false, `${label} must not block smart feed`);
    assert.ok(!control(label).props.disabled, `${label} stays editable`);
  }
  assert.equal(control('单次购买数量').props.min, undefined);

  set('每日最多使用', '');
  set('单次购买数量', '');
  set('每日最多花费', '');
  form.props.onSubmit({ preventDefault() {} });
  await h.flush();
  const parked = f.posts.at(-1).body;
  const policyTools = require('../src/services/ranch-policy');
  const policy = policyTools.normalizePolicy(parked);
  assert.equal(policy.smartFeed, true);
  assert.equal(policy.smartFeedThreshold, 20);
  assert.deepEqual([policy.grassEnabled, policy.buyEnabled, policy.goodsId, policy.purchaseCount], [true, true, '10001', 4]);
  assert.equal(policyTools.isAutomaticActionEnabled(policy, 'addGrass'), false);
  assert.equal(policyTools.isAutomaticActionEnabled(policy, 'buy'), false);

  control('商品', 'select').props.onChange({ target: { value: '10002' } });
  await h.flush();
  assert.doesNotMatch(h.textOf(form), /指定牧草购买暂停/);
  assert.equal(control('每日最多花费').props.required, true);
  assert.equal(control('单次购买数量').props.min, 1);
  control('商店', 'select').props.onChange({ target: { value: '5' } });
  control('商品', 'select').props.onChange({ target: { value: '10001' } });
  await h.flush();
  assert.doesNotMatch(h.textOf(form), /指定牧草购买暂停/);
  assert.equal(control('每日最多花费').props.required, true);

  control('商店', 'select').props.onChange({ target: { value: '6' } });
  control('商品', 'select').props.onChange({ target: { value: '10001' } });
  set('智能供草', false);
  set('每日最多使用', 20);
  set('每日最多花费', 15);
  await h.flush();
  form.props.onSubmit({ preventDefault() {} });
  await h.flush();
  const restored = policyTools.normalizePolicy(f.posts.at(-1).body);
  assert.equal(restored.smartFeed, false);
  assert.equal(restored.smartFeedThreshold, 20);
  assert.equal(policyTools.isAutomaticActionEnabled(restored, 'addGrass'), true);
  assert.equal(policyTools.isAutomaticActionEnabled(restored, 'buy'), true);
});

test('uncertain grass operations show expected versus observed amounts without a human acknowledgement button', async () => {
  const f = fixture(); await h.flush();
  f.read(async () => ({ data: { ok: true, data: { ...state(), lastOperation: {
    id: 'feed-review', action: 'addGrass', outcome: 'unknown', label: '补充牧草', message: '账目暂未匹配',
    reconciliation: { expectedGrass: '5', observedGrass: '5', expectedMachine: '5', observedMachine: '4', checking: false },
  } } } }));
  assert.equal(await f.store.refresh(), true); await h.flush();
  assert.match(h.textOf(f.root), /程序正在自动核账/);
  assert.match(h.textOf(f.root), /牧草扣除回执\s*未确认/);
  assert.match(h.textOf(f.root), /背包牧草前后净变化\s*-5/);
  assert.match(h.textOf(f.root), /牧草机前后净变化\s*4/);
  assert.equal(button(f.root, '已核对，允许继续'), undefined);
  assert.ok(button(f.root, '查看最新数量'));
});

test('feed confirmation shows the debit receipt separately from signed net changes and preserves purchase details', async () => {
  const f = fixture(); await h.flush();
  let operation = {
    id: 'feed-confirmed', action: 'addGrass', outcome: 'confirmed', label: '补充牧草',
    reconciliation: { expectedGrass: '15', observedGrass: '-5', grassNetChange: '5', observedMachine: '-5', confirmedDebit: '15' },
  };
  f.read(async () => ({ data: { ok: true, data: { ...state(), lastOperation: operation } } }));
  assert.equal(await f.store.refresh(), true); await h.flush();
  assert.match(h.textOf(f.root), /牧草扣除回执\s*15/);
  assert.match(h.textOf(f.root), /背包牧草前后净变化\s*5/);
  assert.match(h.textOf(f.root), /牧草机前后净变化\s*-5/);
  operation = {
    id: 'grass-bought', action: 'buy', outcome: 'confirmed', label: '购买牧场商品',
    reconciliation: { expectedGrass: '15', observedGrass: '15', expectedTickets: '900', observedTickets: '900' },
  };
  assert.equal(await f.store.refresh(), true); await h.flush();
  assert.match(h.textOf(f.root), /背包入账\s*预计 15 · 实测 15/);
  assert.match(h.textOf(f.root), /金券支出\s*预计 900 · 实测 900/);
  assert.doesNotMatch(h.textOf(f.root), /牧草扣除回执/);
});

test('the next refresh settles a lost feed HTTP response without a user acknowledgement', async () => {
  const f = fixture(); await h.flush();
  f.prepare(async () => quoteReply('feed-http-lost', 60000));
  assert.ok(await f.store.prepare('addGrass', { facilityId: '22', count: 5 }));
  f.operate(async () => { throw new Error('synthetic lost HTTP response'); });
  await f.store.execute();
  assert.equal(f.store.result.feedOperation, true);
  f.acknowledge(async body => ({ data: { ok: true, data: { id: body.operationId, outcome: 'not_sent', completed: 0 } } }));
  assert.equal(await f.store.refresh(), true);
  assert.equal(f.store.result.outcome, 'not_sent');
  assert.equal(f.posts.filter(p => p.url.endsWith('/acknowledge')).length, 0);
  assert.equal(f.posts.filter(p => p.url.endsWith('/operate')).length, 1);
});

const cancellations = f => f.posts.filter(post => post.url === '/api/ranch/cancel');
const cancelReply = { data: { ok: true, data: { cancelled: true } } };

for (const [label, dismiss] of [
  ['the cancel button', (f, dialog) => h.click(button(dialog, '取消'))],
  ['Escape', (_f, dialog) => dialog.props.onKeydown({ key: 'Escape', preventDefault() {}, stopPropagation() {} })],
  ['the overlay', (_f, dialog) => h.click(dialog.parent)],
]) {
  test(`${label} posts the displayed quote once and clears its confirmation immediately`, async () => {
    const f = await budgetFixture();
    const wait = h.deferred(); f.cancel(() => wait.promise);
    const dialog = h.findAll(f.root, node => node.props.role === 'dialog')[0];
    dismiss(f, dialog); dismiss(f, dialog);
    assert.equal(f.store.quote, null);
    assert.deepEqual(cancellations(f).map(post => [post.body, post.config.headers['x-account-id']]), [
      [{ quoteId: 'original' }, 'account-a'],
    ]);
    wait.resolve(cancelReply); await h.flush();
    assert.equal(f.store.quote, null);
    assert.deepEqual(operates(f), []);
  });
}

for (const reject of [
  () => ({ data: { ok: false, error: '账本未确认取消' } }),
  () => { throw new Error('账本暂不可达'); },
]) {
  test('a failed cancellation is visible without reopening the quote or retrying', async () => {
    const f = await budgetFixture(); f.cancel(reject);
    const cancel = button(f.root, '取消');
    h.click(cancel); h.click(cancel); await h.flush();
    assert.match(h.textOf(f.root), /牧场取消未确认：账本/);
    assert.equal(f.store.quote, null);
    assert.equal(cancellations(f).length, 1);
    assert.deepEqual(operates(f), []);
  });
}

test('refresh and account changes cancel known quotes on their original accounts and isolate late receipts', async () => {
  const f = await budgetFixture();
  const refreshing = h.deferred(); const switching = h.deferred();
  f.cancel(() => refreshing.promise);
  await f.store.refresh();
  assert.equal(f.store.quote, null);
  f.prepare(async () => quoteReply('second', 60000));
  await f.store.prepare('buy', economicIntent);
  f.cancel(() => switching.promise);
  f.mount('account-b'); await h.flush();
  f.prepare(async () => quoteReply('new-account', 60000));
  await f.store.prepare('buy', economicIntent);
  assert.deepEqual(cancellations(f).map(post => post.body.quoteId), ['original', 'second']);
  for (const post of cancellations(f)) {
    const interceptorHeaders = { 'x-account-id': 'account-b' };
    post.config.transformRequest[0](post.body, interceptorHeaders);
    assert.equal(interceptorHeaders['x-account-id'], 'account-a');
    assert.ok(!post.config.signal?.aborted);
  }
  refreshing.resolve({ data: { ok: false, error: '旧刷新取消失败' } });
  switching.resolve(cancelReply);
  await h.flush();
  assert.equal(f.store.accountId, 'account-b');
  assert.equal(f.store.quote.id, 'new-account');
  assert.equal(f.store.error, '');
});

test('unmount abandons its known quote once and old prepare finally cannot unset a reentered prepare', async () => {
  const f = await budgetFixture();
  const old = h.deferred(); const next = h.deferred();
  await f.store.refresh();
  f.prepare(() => old.promise);
  const abandoned = f.store.prepare('buy', economicIntent);
  h.render(null, f.root); f.mount('account-a'); await h.flush();
  f.prepare(() => next.promise);
  const current = f.store.prepare('buy', economicIntent);
  old.resolve(quoteReply('discarded', 60000));
  assert.equal(await abandoned, false);
  assert.equal(f.store.preparing, true);
  assert.equal(f.store.quote, null);
  next.resolve(quoteReply('reentered', 60000));
  assert.equal(await current, true);
  h.render(null, f.root); await h.flush();
  assert.equal(f.store.quote, null);
  assert.deepEqual(cancellations(f).map(post => post.body.quoteId), ['original', 'reentered']);
});

test('an execute in flight sends no cancellation and a prior cancellation cannot alter an unknown result', async () => {
  const f = await budgetFixture();
  const previous = h.deferred(); const sent = h.deferred();
  f.cancel(() => previous.promise);
  h.click(button(f.root, '取消'));
  f.prepare(async () => quoteReply('next', 60000));
  await f.store.prepare('buy', economicIntent);
  f.operate(() => sent.promise);
  const operation = f.store.execute();
  await f.store.closeQuote();
  assert.deepEqual(cancellations(f).map(post => post.body.quoteId), ['original']);
  sent.resolve({ data: { ok: false, error: '执行状态未知' } });
  await operation;
  previous.resolve({ data: { ok: false, error: '旧取消失败' } });
  await h.flush();
  assert.equal(f.store.error, '执行状态未知');
  assert.equal(f.store.result.outcome, 'unknown');
  assert.equal(f.store.result.id, 'next');
  assert.deepEqual(operates(f), ['next']);
});

test('renewal releases the superseded live quote and closing releases the replacement', async () => {
  const f = await budgetFixture();
  f.operate(async () => ({ data: { ok: false, code: 'RANCH_STATE_CHANGED', error: '费用已变化' } }));
  await f.store.execute(); await h.flush();
  f.prepare(async () => quoteReply('updated', 60000));
  h.click(button(f.root, '重新核对')); await h.flush();
  assert.equal(f.store.quote.id, 'updated');
  assert.deepEqual(cancellations(f).map(post => post.body.quoteId), ['original']);
  h.click(button(f.root, '取消')); await h.flush();
  assert.deepEqual(cancellations(f).map(post => post.body.quoteId), ['original', 'updated']);
  assert.deepEqual(operates(f), ['original']);
});

function actualApiFixture(t, respond) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  // Load Axios in its actual Node environment before installing the consumer's window.
  delete globalThis.window;
  const axios = require(path.join(h.WEB, 'node_modules/axios'));
  const token = { value: 'fixture-session-a' }; const selectedAccount = { value: 'account-a' };
  const location = { pathname: '/activity', search: '', href: '' }; const warnings = [];
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location } });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: key => key === 'admin_token' ? token.value : null } });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else delete globalThis.window;
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
  const apiModule = h.evaluateModule(fs.readFileSync(path.join(h.WEB, 'src/api/index.ts'), 'utf8'), spec => {
    if (spec === 'axios') return axios;
    if (spec === '@vueuse/core') return { useStorage: key => key === 'admin_token' ? token : selectedAccount };
    if (spec === '@/stores/toast') return { useToastStore: () => ({ error() {}, warning: value => warnings.push(value) }) };
    if (spec === '@/utils/daily-feedback') return { currentFeedbackTrace: () => '', recordClientFailure() {} };
    if (spec === '@/utils/request-diagnostics') return { requestOperation: () => 'fixture-ranch' };
    if (spec === '@/utils/safe-redirect') return { resolveSafeRedirect: () => '/activity' };
    throw new Error(`unexpected API import ${spec}`);
  }, 'api/index.ts');
  const api = apiModule.default;
  api.defaults.adapter = async config => {
    const reply = await respond(config);
    const response = { status: 200, statusText: '', headers: {}, config, ...reply };
    if (config.validateStatus && !config.validateStatus(response.status))
      throw new axios.AxiosError('fixture rejected response', 'ERR_BAD_REQUEST', config, {}, response);
    return response;
  };
  const p = h.pinia.createPinia(); h.pinia.setActivePinia(p);
  const module = h.evaluateModule(fs.readFileSync(path.join(h.WEB, 'src/stores/ranch.ts'), 'utf8'), spec => spec === 'vue' ? h.vue
    : spec === 'pinia' ? h.pinia : spec === '@/api' ? { __esModule: true, default: api } : undefined);
  const store = module.useRanchStore(p); store.bind('account-a');
  t.after(() => store.cancel());
  return { store, api, token, selectedAccount, location, warnings };
}

test('actual Axios cancellation auth failures cannot clear or redirect a replacement login', async t => {
  const entered = h.deferred(); const late = h.deferred();
  let cancellationStarted = false;
  const f = actualApiFixture(t, async config => {
    if (config.url.endsWith('/cancel')) { cancellationStarted = true; entered.resolve(config); return late.promise; }
    if (config.url.endsWith('/prepare')) return quoteReply('original', 60000);
    return { data: { ok: true, data: state() } };
  });
  await f.store.refresh(); await f.store.prepare('buy', economicIntent);
  const closing = f.store.closeQuote();
  await h.flush();
  assert.equal(cancellationStarted, true, 'the current quote must actually dispatch cancellation before waiting for it');
  const config = await entered.promise;
  assert.equal(config.headers['x-account-id'], 'account-a');
  f.token.value = 'fixture-session-b'; f.selectedAccount.value = 'account-b';
  f.store.bind('account-b'); await f.store.refresh();
  late.resolve({ status: 401, data: { ok: false, error: 'fixture expired authorization' } });
  assert.equal(await closing, false);
  assert.equal(f.token.value, 'fixture-session-b');
  assert.equal(f.location.href, ''); assert.deepEqual(f.warnings, []);
  assert.equal(f.store.error, ''); assert.equal(f.store.accountId, 'account-b');
});

test('a session changed before Axios cancellation dispatch sends no old quote with the new login', async t => {
  let cancels = 0;
  const f = actualApiFixture(t, async config => {
    if (config.url.endsWith('/cancel')) { cancels++; return cancelReply; }
    if (config.url.endsWith('/prepare')) return quoteReply('original', 60000);
    return { data: { ok: true, data: state() } };
  });
  await f.store.refresh(); await f.store.prepare('buy', economicIntent);
  f.api.interceptors.request.use(config => { f.token.value = 'fixture-session-b'; return config; });
  assert.equal(await f.store.closeQuote(), false);
  assert.equal(cancels, 0); assert.equal(f.token.value, 'fixture-session-b');
  assert.equal(f.store.error, ''); assert.equal(f.location.href, '');
});

test('actual Axios late aborted execute cannot replace a newer same-account confirmed result', async t => {
  const entered = h.deferred(); const late = h.deferred(); let operation = null; let quotes = 0; let writes = 0;
  const f = actualApiFixture(t, async config => {
    if (config.url.endsWith('/prepare')) return quoteReply(++quotes === 1 ? 'first' : 'second', 60000);
    if (config.url.endsWith('/operate')) {
      const id = JSON.parse(config.data).quoteId; writes++;
      operation = { id, outcome: 'confirmed', completed: 1, snapshot: state() };
      if (id === 'first') { entered.resolve(); return late.promise; }
      return { data: { ok: true, data: operation } };
    }
    return { data: { ok: true, data: { ...state(), lastOperation: operation } } };
  });
  await f.store.refresh(); await f.store.prepare('produce', { all: true });
  const first = f.store.execute(); await entered.promise;
  f.store.bind('account-a'); await f.store.refresh();
  await f.store.prepare('produce', { all: true }); assert.equal(await f.store.execute(), true);
  late.resolve({ data: { ok: true, data: { id: 'first', outcome: 'confirmed', snapshot: state() } } });
  assert.equal(await first, false);
  f.store.bind('account-a'); await f.store.refresh();
  assert.equal(f.store.result.id, 'second'); assert.equal(f.store.result.outcome, 'confirmed');
  assert.equal(f.store.blocked, false); assert.equal(writes, 2);
});

test('noncooperative old execution success, failure and exception leave a newer observed result intact', async () => {
  for (const response of ['success', 'failure', 'throw']) {
    const f = await budgetFixture(); const late = h.deferred(); f.operate(() => late.promise);
    const old = f.store.execute(); f.mount('account-b'); await h.flush(); f.mount('account-a'); await h.flush();
    const newer = { id: 'newer-observed', outcome: 'confirmed', completed: 1 };
    f.read(async () => ({ data: { ok: true, data: { ...state(), lastOperation: { id: 'original', outcome: 'confirmed' } } } }));
    await f.store.refresh();
    f.read(async () => ({ data: { ok: true, data: { ...state(), lastOperation: newer } } })); await f.store.refresh();
    if (response === 'throw') late.reject(new Error('old execute exception'));
    else late.resolve({ data: response === 'success' ? { ok: true, data: { id: 'original', outcome: 'confirmed', snapshot: state() } } : { ok: false, error: 'old execute failure' } });
    assert.equal(await old, false);
    f.store.bind('account-a');
    assert.equal(f.store.result.id, newer.id, 'the retained result must already belong to the latest observation before refreshing');
    await f.store.refresh();
    assert.equal(f.store.result.id, newer.id); assert.equal(f.store.result.outcome, 'confirmed');
    assert.equal(f.store.error, ''); assert.equal(f.store.blocked, false);
  }
});

test('real service missing confirmation rejects before dispatch and does not strand reentry in an unacknowledgeable result', async () => {
  const { createRanchService } = require('../src/services/ranch-service');
  const file = fixturePath('missing-confirmation-ledger.json');
  const previous = { id: '00000000-0000-0000-0000-000000000002', outcome: 'confirmed', label: '前次完成', completed: 1 };
  const missing = '00000000-0000-0000-0000-000000000003';
  fs.writeFileSync(file, JSON.stringify({ version: 1, quotes: [], lastOperation: previous, lastObservedAt: 1 }), { mode: 0o600 });
  const original = fs.readFileSync(file);
  let calls = 0;
  const service = createRanchService({ file: () => file, network: {
    withRanchScene() { calls++; assert.fail('missing confirmation must not enter a game scene'); },
  } });
  const f = fixture(); await h.flush();
  f.read(async () => ({ data: { ok: true, data: { ...state(), lastOperation: JSON.parse(fs.readFileSync(file, 'utf8')).lastOperation } } }));
  await f.store.refresh();
  f.prepare(async () => quoteReply(missing, 60000));
  f.operate(async () => ({ data: await service.execute(missing) }));
  assert.equal(await f.store.prepare('produce', { all: true }), true);
  assert.equal(await f.store.execute(), false);
  assert.equal(f.store.errorCode, 'RANCH_CONFIRMATION_MISSING');
  assert.equal((await service.acknowledge(missing)).code, 'RANCH_INVALID_ARGUMENT');
  assert.equal(calls, 0); assert.deepEqual(fs.readFileSync(file), original);
  f.store.bind('account-a'); await f.store.refresh();
  assert.equal(f.store.result.id, previous.id); assert.equal(f.store.result.outcome, 'confirmed');
  assert.equal(f.store.blocked, false); assert.equal(f.store.uncertain, false);
  assert.equal(f.posts.filter(post => post.url.endsWith('/acknowledge')).length, 0);
});

test('all known preflight refusals settle only their pending marker while true unknown results stay blocked', async () => {
  for (const code of ['RANCH_CONFIRMATION_MISSING', 'RANCH_QUOTE_EXPIRED', 'RANCH_STATE_CHANGED', 'RANCH_SESSION_CHANGED']) {
    const f = await budgetFixture();
    f.operate(async () => ({ data: { ok: false, code, error: '已知预检拒绝' } }));
    assert.equal(await f.store.execute(), false);
    f.mount('account-b'); await h.flush(); f.mount('account-a'); await h.flush();
    assert.equal(f.store.result, null, code);
    assert.equal(f.store.blocked, false, code);
  }
  const f = await budgetFixture();
  f.operate(async () => { throw new Error('unknown sent operation'); });
  assert.equal(await f.store.execute(), false);
  f.mount('account-b'); await h.flush(); f.mount('account-a'); await h.flush();
  assert.equal(f.store.result.id, 'original'); assert.equal(f.store.result.outcome, 'unknown');
  assert.equal(f.store.blocked, true);
});

test('a late known refusal cannot restore an older observation over the current result', async () => {
  const f = await budgetFixture(); const late = h.deferred(); f.operate(() => late.promise);
  const request = f.store.execute(); f.store.bind('account-a');
  const latest = { id: 'latest', outcome: 'confirmed' };
  f.read(async () => ({ data: { ok: true, data: { ...state(), lastOperation: { id: 'original', outcome: 'confirmed' } } } }));
  await f.store.refresh();
  f.read(async () => ({ data: { ok: true, data: { ...state(), lastOperation: latest } } })); await f.store.refresh();
  late.resolve({ data: { ok: false, code: 'RANCH_CONFIRMATION_MISSING', error: '旧确认不存在' } });
  await request; f.store.bind('account-a');
  assert.equal(f.store.result.id, latest.id); await f.store.refresh();
  assert.equal(f.store.result.id, latest.id); assert.equal(f.store.blocked, false);
});


test('牧场批量出售和推荐补草从同页打开确认，确认前均不执行', async () => {
  const f = fixture(); await h.flush();
  f.read(async () => ({ data: { ok: true, data: {
    ...state(), grass: '30',
    facilities: [{ id: '22', name: '牧草机', capacity: 50, level: 1, feed: { count: 40 } }],
    inventory: [
      { id: '1060001', uid: '9007199254741001', name: '鸡蛋', count: '5', canSell: true, sellPrices: [{ name: '金券', count: '2' }] },
      { id: '1060002', uid: '9007199254741002', name: '鸭蛋', count: '7', canSell: false },
    ],
  } } }));
  await f.store.refresh();
  f.prepare(async () => ({ data: { ok: true, data: { id: 'sale-quote', label: '出售牧场产物', count: 1,
    costItems: [{ name: '鸡蛋', count: '5' }], expectedRewards: [{ name: '金券', count: '10' }], validForMs: 60000 } } }));
  h.click(button(f.root, '批量出售产物（1 批）')); await h.flush();
  assert.deepEqual(f.posts.at(-1).body, { action: 'sell', input: { all: true } });
  assert.match(h.textOf(f.root), /预计获得：金券 × 10/);
  assert.equal(f.posts.filter(post => post.url.endsWith('/operate')).length, 0);
  await f.store.closeQuote();
  h.click(button(f.root, '补草 10 份')); await h.flush();
  assert.deepEqual(f.posts.at(-1).body, { action: 'addGrass', input: { facilityId: '22', count: 10 } });
  assert.equal(f.posts.filter(post => post.url.endsWith('/operate')).length, 0);
});

test('the mounted ranch panel reads the one missing detail automatically and counts every returned friend', async () => {
  const f = fixture(); await h.flush();
  const friends = Array.from({length: 149}, (_, i) => ({gid: String(9007199254740993n + BigInt(i)),
    name: '测试好友' + i, ...(i !== 10 && {ranchSummary: { canSteal: [0,55,148].includes(i), canHelp: [4,7,88,91,130].includes(i) }})}));
  const detail = h.deferred();
  const requests = [];
  f.read(async (url, config) => {
    if (url === '/api/ranch/friends') return { data: { ok: true, data: { friends, knownOnly: true } } };
    requests.push(config.params);
    return detail.promise;
  });
  const section = h.findAll(f.root, node => node.tag === 'details'
    && h.findAll(node, child => child.tag === 'summary' && h.textOf(child).trim() === '好友牧场').length)[0];
  await section.props.onToggle({currentTarget:{open:true}}); await h.flush();
  const select = h.findAll(section, node => node.props['aria-label'] === '选择好友牧场')[0];
  assert.equal(h.findAll(select, node => node.tag === 'option').length,150);
  assert.match(h.textOf(section), /已读取 149 名已知好友/);
  assert.match(h.textOf(section), /本轮可偷 3 人 · 可清理 5 人/);
  assert.match(h.textOf(section), /正在自动读取好友牧场 0\/1/);
  assert.deepEqual(requests, [{ gid: friends[10].gid, lookup: '1' }]);
  detail.resolve({ data: { ok: true, data: { host: friends[10].gid, stealCount: 1, cleanCount: 1 } } });
  await h.flush();
  assert.match(h.textOf(section), /本轮可偷 4 人 · 可清理 6 人/);
  assert.doesNotMatch(h.textOf(section), /待核实|待确认|正在自动读取/);
  assert.equal(select.props.value, '');
  assert.equal(f.posts.filter(row => row.url.endsWith('/operate')).length, 0);
});

test('missing details resume after the request budget returns and an inaccessible friend does not block the next one', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(); await h.flush();
  const hosts = [];
  f.read(async (url, config) => {
    if (url.endsWith('/friends')) return { data: { ok: true, data: { friends: [{ gid: '73' }, { gid: '74' }] } } };
    hosts.push(config.params.gid);
    if (hosts.length === 1) throw { response: { data: { code: 'RANCH_BUDGET_BUSY', retryAfterMs: 9000 } } };
    if (config.params.gid === '73') throw { response: { data: { code: 'RANCH_FRIEND_UNAVAILABLE', error: '游戏未返回可访问的好友牧场' } } };
    return { data: { ok: true, data: { host: '74', stealCount: 0, cleanCount: 1 } } };
  });
  const section = h.findAll(f.root, node => node.tag === 'details' && h.textOf(node).includes('选择好友'))[0];
  await section.props.onToggle({ currentTarget: { open: true } }); await h.flush();
  assert.deepEqual(hosts, ['73']);
  assert.match(h.textOf(section), /将自动继续/);
  t.mock.timers.tick(8999); await h.flush();
  assert.deepEqual(hosts, ['73']);
  t.mock.timers.tick(1); await h.flush();
  assert.deepEqual(hosts, ['73', '73', '74']);
  assert.match(h.textOf(section), /本轮可偷 0 人 · 可清理 1 人/);
  assert.match(h.textOf(section), /1 位好友（游戏未返回可访问的好友牧场）/);
  assert.doesNotMatch(h.textOf(section), /待确认|待核实|将自动继续/);
});

test('closing and switching accounts cancel missing details and discard late game responses', async () => {
  const f = fixture(); await h.flush();
  const reads = [];
  const section = () => h.findAll(f.root, node => node.tag === 'details' && h.textOf(node).includes('选择好友'))[0];
  const open = () => section().props.onToggle({ currentTarget: { open: true } });
  f.read(async (url, config) => {
    const account = config.headers['x-account-id'];
    if (url.endsWith('/friends')) return { data: { ok: true, data: { friends: account === 'account-a'
      ? [{ gid: '73' }, { gid: '74' }] : [{ gid: '75', ranchSummary: { canSteal: false, canHelp: false } }] } } };
    if (!url.endsWith('/friend')) return { data: { ok: true, data: state() } };
    const pending = h.deferred();
    reads.push({ pending, config, account });
    return pending.promise;
  });
  await open(); await h.flush();
  const reply = { data: { ok: true, data: { host: '73', stealCount: 1, cleanCount: 1 } } };
  await section().props.onToggle({ currentTarget: { open: false } });
  assert.equal(reads[0].config.signal.aborted, true);
  reads[0].pending.resolve(reply); await h.flush();
  assert.equal(reads.length, 1);
  await open(); await h.flush();
  assert.equal(reads.length, 2);
  f.mount('account-b'); await h.flush();
  assert.equal(reads[1].config.signal.aborted, true);
  await open(); await h.flush();
  reads[1].pending.resolve(reply); await h.flush();
  assert.deepEqual(reads.map(row => [row.account, row.config.params.gid]), [['account-a', '73'], ['account-a', '73']]);
  assert.match(h.textOf(section()), /本轮可偷 0 人 · 可清理 0 人/);
  assert.doesNotMatch(h.textOf(section()), /待核实|正在自动读取/);
});

test('首页运行日志的牧场筛选展示名单、调度和已确认动作，实时系统消息不会混入', () => {
  const file = path.join(h.WEB, 'src/utils/automation-observability.ts');
  const { matchesRuntimeLogFilter, AUTOMATION_LOG_EVENT_GROUPS, RANCH_LOG_EVENT_LABELS } = h.evaluateModule(fs.readFileSync(file, 'utf8'), () => undefined);
  const filter = { module: 'ranch', event: AUTOMATION_LOG_EVENT_GROUPS.find(g => g.label.endsWith('牧场')).value, isWarn: '', keyword: '' };
  const rows = ['ranch_schedule', 'ranch_roster_scan', 'ranch_automation_action'].map(event => ({ tag: '牧场', msg: '牧场', meta: { module: 'ranch', event } }));
  rows.push({tag: '系统', msg: '登录', meta: {module: 'system'}});
  assert.deepEqual(rows.filter(row => matchesRuntimeLogFilter(row, filter)).map(row => row.meta.event), ['ranch_schedule', 'ranch_roster_scan', 'ranch_automation_action']);
  assert.deepEqual(rows.slice(0, 3).map(row => RANCH_LOG_EVENT_LABELS[row.meta.event]), ['调度', '名单核对', '操作回执']);
});

test('manual timeout follows its own receipt, ignores a mismatched reply and never rolls back a completed check to a cached pending state', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  await h.flush();
  const held = { id: 'manual-buy', action: 'buy', label: '购买', outcome: 'unknown' };
  let reads = 0;
  f.read(async (url, config) => {
    if (!url.endsWith('/operation'))
      return { data: { ok: true, data: { ...state(), lastOperation: held } } };
    assert.equal(config.params.operationId, held.id);
    assert.equal(config.headers['x-account-id'], 'account-a');
    reads++;
    return { data: { ok: true, data: { ...held, id: reads === 1 ? 'different' : held.id, outcome: 'replanned' } } };
  });
  await f.store.refresh();
  await h.flush();
  t.mock.timers.tick(15000);
  await h.flush();
  assert.equal(f.store.blocked, true);
  t.mock.timers.tick(30000);
  await h.flush();
  assert.equal(f.store.blocked, false);
  assert.equal(f.store.result.outcome, 'replanned');
  await f.store.refresh();
  t.mock.timers.tick(600000);
  await h.flush();
  assert.equal(f.store.result.outcome, 'replanned');
  assert.equal(reads, 2);
  assert.equal(f.posts.length, 0);
});

test('ranch mischief is opt-in and saves only the chosen friend and daily limit for the current account', async () => {
  const f = fixture();
  await h.flush();
  const form = h.findAll(f.root, node => node.tag === 'form')[0];
  const input = text => h.findAll(form, node => node.tag === 'label' && h.textOf(node).trim() === text)
    .flatMap(label => h.findAll(label, node => node.tag === 'input'))[0];
  assert.equal(input('好友 GID'), undefined);
  input('自动在指定好友牧场放蚊子').props['onUpdate:modelValue'](true);
  await h.flush();
  input('好友 GID').props['onUpdate:modelValue']('73');
  assert.equal(input('每日上限（次）'), undefined);
  input('按游戏剩余次数').props['onUpdate:modelValue'](false);
  await h.flush();
  assert.equal(input('每日上限（次）').props.max, undefined);
  input('每日上限（次）').props['onUpdate:modelValue'](8);
  await h.flush();
  form.props.onSubmit({ preventDefault() {} });
  await h.flush();
  const saved = f.posts.find(row => row.url.endsWith('/automation'));
  assert.equal(saved.config.headers['x-account-id'], 'account-a');
  assert.equal(saved.body.friendMosquito, true);
  assert.equal(saved.body.mosquitoTarget, '73');
  assert.equal(saved.body.mosquitoDailyLimit, 8);
});

test('罐头加速和补罐分别选择，关闭策略时清除补罐授权，切号不带入未保存的设置', async () => {
  const f = fixture();
  await h.flush();
  const control = name => h.findAll(f.root, node => node.props.name === name)[0];
  const set = async (name, value) => {
    control(name).props['onUpdate:modelValue'](value);
    await h.flush();
  };
  const save = async () => {
    h.findAll(f.root, node => node.tag === 'form')[0].props.onSubmit({ preventDefault() {} });
    await h.flush();
    return f.posts.at(-1);
  };
  assert.equal(control('canRanchId'), undefined);
  await set('canEnabled', true);
  assert.equal(control('canOrganicRefillReserve'), undefined);
  assert.match(h.textOf(f.root), /需启用牧场自动化/);
  const rule = { canRanchId: '11', canBucketIds: ['7003', '7004'], canStage: 2, canDailyMinutes: 120,
    canOrdinaryReserveMinutes: 10, canOrganicReserveMinutes: 20, canRefill: true, canRefillDailyLimit: 2,
    canOrdinaryRefillReserve: 0, canOrganicRefillReserve: 1 };
  for (const [key, value] of Object.entries(rule)) await set(key, value);
  assert.equal(f.posts.length, 0);
  assert.match(h.textOf(f.root), /不购买/);
  const saved = await save();
  assert.equal(saved.config.headers['x-account-id'], 'account-a');
  assert.equal(saved.body.enabled, false);
  for (const [key, value] of Object.entries(rule)) assert.deepEqual(f.store.automation.policy[key], value);
  await set('canOrganicRefillReserve', '');
  await set('canEnabled', false);
  const disabled = (await save()).body;
  assert.equal(disabled.canEnabled, false);
  assert.equal(disabled.canRefill, false);
  assert.equal(disabled.canOrganicRefillReserve, 1);
  await set('canEnabled', true);
  f.mount('account-b');
  await h.flush();
  assert.equal(control('canStage'), undefined);
  assert.equal(f.posts.length, 2);
});

test('旧罐头设置在面板中只选择原桶并保留原有时长和库存下限', async () => {
  const f = fixture({ canEnabled: true, canBucketId: '7004', canRanchId: '11', canStage: 2,
    canDailyMinutes: 10, canReserveMinutes: 17, canRefill: true, canRefillDailyLimit: 1, canRefillReserve: 3 });
  await h.flush();
  const form = h.findAll(f.root, node => node.tag === 'form')[0];
  assert.equal(h.findAll(form, node => node.props.name === 'canOrdinaryReserveMinutes').length, 0);
  form.props.onSubmit({ preventDefault() {} });
  await h.flush();
  const rule = f.posts.at(-1).body;
  assert.deepEqual([...rule.canBucketIds], ['7004']);
  assert.deepEqual([rule.canOrganicReserveMinutes, rule.canOrganicRefillReserve], [17, 3]);
});

test('shine overview explains missing materials and recommends a coupon-free draft without operating the ranch', async () => {
  const f = fixture({ shineCouponLimit: 9 });
  await h.flush();
  f.store.state = { ...state(), level: 26, shine: {
    unlocked: true, gifts: '2', remaining: { pine: 2, pineTotal: 3, coupons: 3 },
    animals: [{ animalId: '60002', itemId: '67002', name: '鸭', source: '1008', price: 1000, tickets: 1080,
      affordable: false, missing: [{ count: '78', name: '松果' }, { count: '2', name: '金券' }] }],
  } };
  f.store.view = 'shine';
  await h.flush();
  const text = h.textOf(f.root).replace(/\s+/g, '');
  assert.match(text, /闪耀鸭幼崽/);
  assert.match(text, /还差78松果、2金券/);
  assert.match(text, /背包内的闪耀礼包×2/);
  assert.ok(button(f.root, '配置闪耀托管'));
  h.click(button(f.root, '使用不花点券的推荐设置'));
  await h.flush();
  assert.equal(f.posts.length, 0);
  h.findAll(f.root, node => node.tag === 'form')[0].props.onSubmit({ preventDefault() {} });
  await h.flush();
  assert.deepEqual(f.posts.map(p => p.url), ['/api/ranch/automation']);
  const { body } = f.posts[0];
  for (const key of ['enabled', 'shineResearch', 'shineCollectSet', 'shineRaise', 'shineDisplay', 'harvest', 'produce'])
    assert.equal(body[key], true, key);
  assert.equal(body.shineCouponLimit, 0);
  assert.ok(body.shinePineLimit > 0 && body.shineTicketLimit > 0);
});

test('闪耀卡按幼崽来源显示北京时间，生产只预览就绪的闪耀目标', async () => {
  const f = fixture();
  await h.flush();
  const animals = [
    { id: 1, ranchId: '11', name: '闪耀鸭', stage: 1, mutation: { mutation_type: 0 }, shineCubId: '67002', infantReadyAtMs: '1797708122590' },
    { id: 2, ranchId: '11', name: '闪耀鹅', canProduce: true, mutation: { mutation_type: 2 } },
    { id: 3, ranchId: '11', name: '鸡', canProduce: true },
  ];
  f.store.state = { ...state(), level: 26, animals, serverTime: 1797704534000, shine: { unlocked: true, animals: [] } };
  f.store.view = 'shine';
  await h.flush();
  assert.match(h.textOf(f.root).replace(/\s+/g, ''), /在养闪耀2.*闪耀鸭幼崽期·03:22进入成长期/);
  assert.equal(f.posts.length, 0);
  h.click(button(f.root, '开始生产 × 1'));
  await h.flush();
  assert.deepEqual(f.posts.map(row => row.url), ['/api/ranch/prepare']);
  assert.deepEqual(f.posts[0].body, { action: 'produce', input: { targets: [{ ranchId: '11', animalId: 2 }] } });
});

test('闪耀卡只在有干净空位时预览放养，空位货架待收时先说明收获范围', async () => {
  const f = fixture();
  await h.flush();
  const cubs = [{ id: '67002', name: '闪耀鸭幼崽', shineCub: true, count: '1', husbandryType: 1 }];
  const ranch = { capacity: 2, count: 1, husbandryType: 1, openSlots: 0, animals: [], shelves: [{ slot: 2, canCollect: true }], hazards: [] };
  f.store.state = { ...state(), level: 26, cubs, facilities: [{ id: '11', active: true, ranch }], shine: { unlocked: true, animals: [] } };
  f.store.view = 'shine';
  await h.flush();
  assert.ok(button(f.root, '收获全部动物与货架 × 1'));
  assert.equal(button(f.root, '放养闪耀鸭幼崽'), undefined);
  f.store.state = { ...f.store.state, facilities: [{ id: '12', active: true, ranch: { ...ranch, openSlots: 1, shelves: [] } }] };
  await h.flush();
  h.click(button(f.root, '放养闪耀鸭幼崽 × 1'));
  await h.flush();
  assert.deepEqual(f.posts.map(row => row.body), [{ action: 'place', input: { itemId: '67002', ranchId: '12', count: 1 } }]);
});

test('闪耀卡按窝舍和槽位匹配货架，明确整场范围并只预览一次', async () => {
  const f = fixture();
  await h.flush();
  const animals = [
    { id: 1, ranchId: '11', slot: 1, name: '闪耀鸭', animalId: '60002', shineCubId: '67002', stage: 3, produceCount: 1, maxProduceCount: 2, producing: true },
    { id: 2, ranchId: '12', slot: 1, name: '鹅', canHarvest: true },
  ];
  const facility = (id, name, canCollect) => ({ id, active: true, ranch: { capacity: 2, count: 1, husbandryType: 1,
    shelves: [{ slot: 1, canCollect, products: [{ name, count: '31' }] }], hazards: [], animals: [] } });
  f.store.state = { ...state(), level: 26, animals, facilities: [facility('11', '鸭蛋', false), facility('12', '鹅蛋', true)],
    shine: { unlocked: true, animals: [] } };
  f.store.view = 'shine';
  await h.flush();
  const text = () => h.textOf(f.root).replace(/\s+/g, '');
  assert.doesNotMatch(text(), /货架可收|收获全部动物与货架|鹅蛋/);
  assert.match(text(), /生产1\/2/);
  f.store.state.facilities[0].ranch.shelves[0].canCollect = true;
  await h.flush();
  assert.match(text(), /货架可收.*鸭蛋×31/);
  assert.doesNotMatch(text(), /鹅蛋/);
  assert.match(text(), /其他2个目标/);
  assert.equal(f.posts.length, 0);
  h.click(button(f.root, '收获全部动物与货架 × 3'));
  await h.flush();
  assert.deepEqual(f.posts.map(row => row.url), ['/api/ranch/prepare']);
  assert.deepEqual(f.posts[0].body, { action: 'harvest', input: { all: true } });
});

test('闪耀装扮放置后展示实有数量，不把背包礼包算成待收货架或重新要求培育', async () => {
  const f = fixture();
  await h.flush();
  f.store.state = { ...state(), animals: [], level: 26, shine: { unlocked: true, animals: [], gifts: '2', display: {
    used: 1, limit: 3, effects: [], entries: [{ animalId: '60002', name: '闪耀鸭', slot: 1, score: 80 }], available: [] } } };
  f.store.view = 'shine';
  await h.flush();
  const text = h.textOf(f.root).replace(/\s+/g, '');
  assert.match(text, /已放置1件闪耀装扮/);
  assert.match(text, /背包内的闪耀礼包×2/);
  assert.doesNotMatch(text, /在培育所获得幼崽|货架可收|领取闪耀礼包/);
  assert.equal(f.posts.length, 0);
});

test('闪耀装扮预览遵守托管目标和空位，跳过更高分的其他加成', async () => {
  const f = fixture({ shineColor: 2 });
  await h.flush();
  const available = [
    { name: '闪耀鹅', uid: '5', known: true, slot: 0, color: 1, effect: '金券收益', score: 95 },
    { name: '闪耀鸭', uid: '9007199254740995', known: true, slot: 0, color: 2, effect: '牧场经验', score: 80 },
  ];
  f.store.state = { ...state(), animals: [], level: 26, shine: { unlocked: true, animals: [],
    display: { used: 3, limit: 3, entries: available, available, effects: [] } } };
  f.store.view = 'shine';
  await h.flush();
  assert.doesNotMatch(h.textOf(f.root), /推荐闪耀/);
  f.store.state.shine.display.used = 1;
  await h.flush();
  assert.match(h.textOf(f.root), /推荐闪耀鸭，可提升牧场经验/);
  assert.equal(f.posts.length, 0);
  h.click(button(f.root, '放置闪耀鸭 · 80 分'));
  await h.flush();
  assert.deepEqual(f.posts.map(row => row.url), ['/api/ranch/prepare']);
  assert.deepEqual(f.posts[0].body, { action: 'displayShine', input: { uid: '9007199254740995' } });
});

function timedShineState() {
  return { ...state(), level: 26, serverTime: 5000, animals: [
    { id: 1, ranchId: '11', name: '闪耀鸭', shineCubId: '67002', growReadyAtMs: '10000' },
  ], shine: { unlocked: true, animals: [], nextChange: { at: 10000, remainingMs: 5000 } } };
}
test('到点遇到请求预算不足，下一分钟只补读一次，真实读回前保留旧值并禁止操作', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const view of ['shine', 'animals']) {
    const f = fixture();
    await h.flush();
    const reads = [];
    const old = view === 'shine' ? timedShineState() : pastureView();
    if (old.shine) old.shine.gifts = '4';
    f.read(async (_url, { params }) => {
      reads.push(params.view);
      if (reads.length === 1) throw Object.assign(new Error(budgetError), { response: { status: 409, ...budgetDenied() } });
      const fresh = view === 'shine' ? timedShineState() : pastureView(true);
      if (fresh.shine) fresh.shine.gifts = '5';
      return { data: { ok: true, data: fresh } };
    });
    f.store.state = old;
    f.store.view = view;
    await h.flush();
    t.mock.timers.tick(10000); await h.flush();
    assert.equal(f.store.errorCode, 'RANCH_BUDGET_BUSY');
    assert.match(h.textOf(f.root), /正在显示上次数据，约一分钟后自动刷新一次/);
    assert.equal(f.store.blocked, true);
    if (view === 'shine') assert.equal(f.store.state.shine.gifts, '4');
    t.mock.timers.tick(59999); await h.flush();
    assert.equal(reads.length, 1);
    t.mock.timers.tick(1); await h.flush();
    const requestView = view === 'shine' ? 'shine' : 'overview';
    assert.deepEqual(reads, [requestView, requestView]);
    assert.equal(f.store.error, '');
    assert.equal(f.store.blocked, false);
    assert.doesNotMatch(h.textOf(f.root), /正在显示上次数据/);
    if (view === 'shine') assert.equal(f.store.state.shine.gifts, '5');
    t.mock.timers.tick(180000); await h.flush();
    assert.equal(reads.length, 2);
    assert.deepEqual(f.posts, []);
    h.render(null, f.root);
  }
});

test('到点补读只处理本次临时繁忙，持续繁忙、业务错误和后来发起的读取都不循环', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const mode of ['busy', 'denied', 'manual', 'view', 'account', 'unmount', 'other-error', 'new-state', 'pending', 'recovery']) {
    const f = fixture();
    await h.flush();
    let reads = 0;
    f.read(async url => {
      if (url.endsWith('/operation')) return { data: { ok: true, data: { id: 'active', outcome: 'pending' } } };
      reads++;
      return budgetDenied(mode === 'denied' ? { code: 'RANCH_LOCKED', error: '尚未解锁' } : {});
    });
    f.store.state = timedShineState();
    f.store.view = 'shine';
    await h.flush();
    t.mock.timers.tick(7000); await h.flush();
    assert.equal(reads, 1, mode);
    if (mode === 'manual') await f.store.refresh();
    if (mode === 'view') {
      f.store.view = 'shop';
      await h.flush();
      f.store.view = 'shine';
    }
    if (mode === 'other-error') f.store.error = '取消未确认';
    if (mode === 'new-state') f.store.state = timedShineState();
    if (mode === 'pending') f.store.result = { id: 'active', outcome: 'pending' };
    if (mode === 'recovery') f.store.state.sceneRecoveryRequired = true;
    if (mode === 'account') {
      f.read(async () => ({ data: { ok: true, data: state() } }));
      f.mount('account-b');
    }
    if (mode === 'unmount') h.render(null, f.root);
    await h.flush();
    for (let i = 0; i < 3; i++) {
      t.mock.timers.tick(90000); await h.flush();
    }
    assert.equal(reads, ['busy', 'manual'].includes(mode) ? 2 : 1, mode);
    if (mode === 'busy') assert.equal(f.store.error, budgetError);
    if (mode === 'other-error') assert.equal(f.store.error, '取消未确认');
    if (mode === 'denied') assert.equal(f.store.error, '尚未解锁');
    assert.deepEqual(f.posts, []);
    h.render(null, f.root);
  }
});

test('到点补读在后台、确认框和保存期间暂停，回来后只读一次', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  await h.flush();
  const doc = globalThis.document;
  const listeners = new Set();
  globalThis.document = { ...doc, hidden: false,
    addEventListener(k, fn) { if (k === 'visibilitychange') listeners.add(fn); },
    removeEventListener(k, fn) { if (k === 'visibilitychange') listeners.delete(fn); },
  };
  t.after(() => { h.render(null, f.root); globalThis.document = doc; });
  let reads = 0;
  f.read(async () => ++reads === 1 ? budgetDenied({ code: 'RANCH_FARM_PRIORITY' }) : { data: { ok: true, data: state() } });
  f.store.state = timedShineState();
  f.store.view = 'shine';
  await h.flush();
  t.mock.timers.tick(7000); await h.flush();
  globalThis.document.hidden = true;
  t.mock.timers.tick(60000); await h.flush();
  assert.equal(reads, 1);
  f.store.quote = { id: 'active', label: '确认中', costItems: [], expectedRewards: [] };
  globalThis.document.hidden = false;
  for (const listener of [...listeners]) listener();
  await h.flush();
  assert.equal(reads, 1);
  assert.equal(f.store.quote.id, 'active');
  f.store.savingAutomation = true;
  f.store.quote = null;
  await h.flush();
  assert.equal(reads, 1);
  f.store.savingAutomation = false;
  await h.flush();
  assert.equal(reads, 2);
  assert.deepEqual(f.posts, []);
  h.render(null, f.root);
  assert.equal(listeners.size, 0);
});

test('闪耀页只在一个阶段边界自动读取一次，同一旧快照不会循环或写入', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  await h.flush();
  let reads = 0;
  f.read(async (_url, config) => {
    reads++;
    assert.equal(config.params.view, 'shine');
    return { data: { ok: true, data: timedShineState() } };
  });
  f.store.state = timedShineState();
  f.store.view = 'shine';
  await h.vue.nextTick();
  await h.flush();
  assert.equal(f.store.view, 'shine');
  assert.equal(f.store.state?.shine?.nextChange?.remainingMs, 5000);
  assert.match(h.textOf(f.root), /到点自动刷新/);
  t.mock.timers.tick(4999); await h.flush();
  assert.equal(reads, 0);
  t.mock.timers.tick(3001); await h.flush();
  assert.equal(reads, 1);
  t.mock.timers.tick(90000); await h.flush();
  assert.equal(reads, 1);
  assert.equal(f.posts.length, 0);
  h.render(null, f.root);
});

test('闪耀页不会中断确认，离开、换号、卸载后原定到点读取失效', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const mode of ['preview', 'other', 'switched', 'removed']) {
    const f = fixture();
    await h.flush();
    let shineReads = 0;
    f.read(async (_url, config) => {
      if (config.params.view === 'shine') shineReads++;
      return { data: { ok: true, data: state() } };
    });
    f.store.view = 'shine'; f.store.state = timedShineState();
    await h.flush();
    if (mode === 'other') f.store.view = 'animals';
    if (mode === 'switched') f.mount('account-b');
    if (mode === 'removed') h.render(null, f.root);
    if (mode === 'preview') f.store.quote = { id: 'existing', label: '确认中', costItems: [], expectedRewards: [] };
    await h.flush(); t.mock.timers.tick(10000); await h.flush();
    assert.equal(shineReads, 0, mode);
    assert.equal(f.posts.length, 0, mode);
    if (mode === 'preview') {
      assert.equal(f.store.quote.id, 'existing');
      f.store.quote = null;
      await h.flush();
      assert.equal(shineReads, 1);
    }
    h.render(null, f.root);
  }
});

test('闪耀自动刷新会等撤销操作完成，撤销失败保留原提示', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const cancelled of [true, false]) {
    const f = fixture();
    await h.flush();
    let reads = 0;
    const release = h.deferred();
    f.cancel(() => release.promise);
    f.read(async () => { reads++; return { data: { ok: true, data: state() } }; });
    f.store.state = timedShineState();
    f.store.view = 'shine';
    f.store.quote = { id: 'existing', label: '确认中', costItems: [], expectedRewards: [] };
    await h.vue.nextTick();
    t.mock.timers.tick(10000); await h.flush();
    const close = f.store.closeQuote();
    await h.flush();
    assert.equal(reads, 0);
    release.resolve({ data: { ok: true, data: { cancelled } } });
    assert.equal(await close, cancelled);
    await h.flush();
    assert.equal(reads, cancelled ? 1 : 0);
    if (!cancelled) assert.match(f.store.error, /取消未确认/);
    assert.deepEqual(f.posts.map(p => p.url), ['/api/ranch/cancel']);
    h.render(null, f.root);
  }
});

test('品种收集按当前授权展示进度、费用和停止原因，旧策略不沿用新报价', async () => {
  const f = fixture({ enabled: true, shineResearch: true, shineCollectSet: true });
  await h.flush();
  const rows = ['鸭', '鹅', '兔子', '火鸡'].map((name, i) => ({ name, animalId: String(60002 + i),
    status: ['placed', 'missing', 'raising', 'stored'][i] }));
  const plan = { revision: 0, animalId: '60003' };
  f.store.state = { ...state(), level: 26, shine: { unlocked: true, collection: { rows, count: 3, plan },
    animals: [{ animalId: '60003', name: '鹅', source: '1008', price: 1000, tickets: 2712 }] } };
  f.store.view = 'shine';
  await h.flush();
  const text = () => h.textOf(f.root).replace(/\s+/g, '');
  assert.match(text(), /品种收集3\/4鸭展示中鹅缺少兔子在养火鸡入库/);
  assert.match(text(), /优先补齐闪耀鹅，预计使用1000松果和2712金券/);
  const c = f.store.state.shine.collection;
  c.plan.revision++;
  await h.flush();
  assert.doesNotMatch(text(), /优先补齐闪耀鹅/);
  c.plan = { revision: 0, reason: 'shine_budget' };
  await h.flush();
  assert.match(text(), /剩余材料或今日额度不足/);
  c.count = 4;
  c.rows[1].status = 'cub';
  await h.flush();
  assert.match(text(), /四个品种已集齐，自动培育已暂停/);
  f.store.state.shine.collection = null;
  await h.flush();
  assert.match(text(), /已暂停补齐并保留材料/);
  assert.equal(f.posts.length, 0);
});

test('闪耀培育目标在窄屏使用短选项，选项外显示是否继续消耗预算', async () => {
  const f = fixture({ enabled: true, shineResearch: true, shineCollectSet: false, shineAnimal: '' });
  await h.flush();
  const goal = () => h.findAll(f.root, node => node.props['aria-label'] === '闪耀培育目标')[0];
  const description = () => h.findAll(f.root, node => node.props.id && node.props.id === goal().props['aria-describedby']);
  const options = h.findAll(goal(), node => node.tag === 'option');
  assert.equal(options.length, 6);
  const continuous = options.find(node => node.props.value === '');
  assert.equal(h.textOf(continuous).trim(), '持续培育');
  assert.equal(description().length, 1);
  assert.match(h.textOf(description()[0]), /幼崽.*在养/);
  assert.match(h.textOf(description()[0]), /集齐后.*预算.*继续/);
  goal().props.onChange({ target: { value: 'collect' } });
  await h.flush();
  assert.equal(description().length, 1);
  assert.match(h.textOf(description()[0]), /只培育缺少的品种/);
  assert.doesNotMatch(h.textOf(description()[0]), /集齐后.*继续/);
  goal().props.onChange({ target: { value: '60004' } });
  await h.flush();
  assert.equal(goal().props['aria-describedby'], undefined);
  assert.equal(description().length, 0);
  assert.equal(f.posts.length, 0);
});

test('推荐设置保留品种和正数限额，确认后只保存互斥的培育目标', async () => {
  for (const [value, target, collect] of [['60004', '60004', false], ['collect', '', true], ['', '', false]]) {
    const f = fixture({ shineAnimal: '60003', shineTicketLimit: 3751, shinePineLimit: 2000 });
    await h.flush();
    h.click(button(f.root, '使用不花点券的推荐设置'));
    await h.flush();
    const select = h.findAll(f.root, node => node.props['aria-label'] === '闪耀培育目标')[0];
    assert.equal(select.props.value, '60003');
    select.props.onChange({ target: { value } });
    await h.flush();
    assert.equal(f.posts.length, 0);
    h.findAll(f.root, node => node.tag === 'form')[0].props.onSubmit({ preventDefault() {} });
    await h.flush();
    const { body } = f.posts[0];
    assert.equal(body.shineCollectSet, collect);
    assert.equal(body.shineAnimal, target);
    assert.equal(body.shineTicketLimit, 3751);
    assert.equal(body.shinePineLimit, 2000);
  }
});

test('幼崽按窝棚筛选，可购买排除未解锁和余额不足，切饲料不沿用筛选', async () => {
  const f = fixture();
  await h.flush();
  const card = (name, room, level, count, available = true) => ({
    id: String(level), reward: { name, count: '1' }, animal: { husbandry_type: room, max_produce_count: 2 },
    requiredLevel: String(level), produce: { name: '幼崽产物', count: '30' }, product: { name, count: '1' },
    price: { id: '1007', name: '金券', count: String(count) }, available, maxCount: 10, remaining: null,
  });
  const goods = [card('小熊猫', '窝', 69, 10), card('穿山甲', '窝', 72, 200), card('袋鼠', '棚', 75, 30), card('羚羊', '棚', 87, 20, false)];
  f.store.view = 'shop';
  const unlocks = { unlocked: 3, total: 4, last: { level: 75, name: '袋鼠' }, next: { level: 87, name: '羚羊' } };
  f.store.state = { ...state(), currencies: [{ id: '1007', available: '40' }], shop: { shopId: '5', goods, unlocks } };
  await h.flush();
  const names = () => h.findAll(f.root, x => x.tag === 'article').map(x => h.textOf(x)).filter(x => x.includes('幼崽产物'));
  const choose = async label => {
    h.click(h.buttonsOf(f.root).find(node => h.textOf(node).trim() === label));
    await h.flush();
  };
  assert.equal(names().length, 4);
  await choose('棚');
  assert.equal(names().length, 2);
  assert.match(names()[1], /羚羊.*棚.*87\s*级.*30.*2\s*轮.*成熟收获.*羚羊/s);
  await choose('可购买');
  assert.deepEqual(names().map(row => row.match(/小熊猫|穿山甲|袋鼠|羚羊/)[0]), ['袋鼠', '小熊猫']);
  assert.match(h.textOf(f.root).replace(/\s+/g, ''), /已解锁3\/4种牧场87级解锁羚羊/);
  f.store.state.shop.unlocks = { ...unlocks, unlocked: 4, next: null };
  await h.flush();
  assert.match(h.textOf(f.root), /本期幼崽已全部解锁/);
  await choose('窝');
  assert.equal(names().length, 2);
  f.store.shopId = '6';
  f.store.state = { ...state(), shop: { shopId: '6', goods: [{ ...goods[0], animal: null, reward: { name: '牧草包', count: '1' } }] } };
  await h.flush();
  assert.match(h.textOf(f.root), /牧草包/);
  assert.doesNotMatch(h.textOf(f.root), /已解锁|本期幼崽/);
  assert.equal(f.posts.length, 0);
});

test('展示倒计时跨点只读一次、先等报价完成，不推算到账也不跟到另一个账号', async t => {
  const f = fixture();
  await h.flush();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const doc = globalThis.document;
  const listeners = new Set();
  globalThis.document = { ...doc, hidden: false,
    addEventListener(k, fn) { if (k === 'visibilitychange') listeners.add(fn); },
    removeEventListener(k, fn) { if (k === 'visibilitychange') listeners.delete(fn); },
  };
  t.after(() => { h.render(null, f.root); globalThis.document = doc; });
  const start = Date.UTC(2026, 11, 18, 1);
  const display = count => ({ ...state(), level: 26, serverTime: start + elapsed, shine: {
    unlocked: true, animals: [], gifts: '0', display: { used: 2, limit: 3, effects: [], entries: [1, 2].map(slot => ({
      name: '闪耀鸭', slot, score: 81, placedAt: start - 14399000,
      production: { count, nextAt: start + 1000 + 14400000 * count, intervalMs: 14400000 },
    })) },
  } });
  let reads = 0;
  f.read(async () => {
    reads++;
    return { data: { ok: true, data: display(1) } };
  });
  f.store.state = display(0);
  f.store.view = 'shine';
  await h.flush();
  const text = () => h.textOf(f.root).replace(/\s+/g, '');
  assert.match(text(), /展示产出×000:00:01/);
  assert.match(text(), /下轮09:00:01（北京）/);
  f.store.preparing = true;
  elapsed = 3000;
  t.mock.timers.tick(3000);
  await h.flush();
  assert.equal(reads, 0);
  assert.match(text(), /展示产出×0本轮已到时/);
  f.store.preparing = false;
  globalThis.document.hidden = true;
  elapsed += 1000;
  t.mock.timers.tick(1000);
  await h.flush();
  assert.equal(reads, 0);
  assert.equal(listeners.size, 1);
  globalThis.document.hidden = false;
  for (const listener of [...listeners]) listener();
  await h.flush();
  assert.equal(reads, 1);
  assert.match(text(), /展示产出×1/);
  assert.match(text(), /背包内的闪耀礼包×0/);
  f.read(async () => {
    reads++;
    return { data: { ok: true, data: state() } };
  });
  f.mount('account-b');
  await h.flush();
  assert.equal(reads, 2);
  assert.equal(listeners.size, 0);
  elapsed += 14410000;
  t.mock.timers.tick(14410000);
  await h.flush();
  assert.equal(reads, 2);
  assert.doesNotMatch(text(), /展示产出/);
  assert.equal(f.posts.length, 0);
});

async function checkPartialShineDisplay(t, coordinated) {
  const f = fixture();
  await h.flush();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  t.after(() => { h.render(null, f.root); });
  const start = Date.UTC(2026, 11, 18, 1);
  const snapshot = () => ({ ...state(), animals: [], level: 26, serverTime: start + elapsed, shine: {
    unlocked: true, remaining: { pine: 0, pineTotal: 3, coupons: 0, resetAt: start + 35000000 },
    nextChange: coordinated ? { at: start + 35000000, remainingMs: 35000000 - elapsed } : undefined,
    animals: ['鸭', '鹅', '兔子', '火鸡'].map((name, i) => ({ name, itemId: String(67002 + i), missing: [] })),
    gifts: '0', display: { used: 1, limit: 3, readOnly: true, effects: [], entries: [
      { name: '闪耀鸭', uid: '', slot: 1, known: true, score: 85, effect: '金券收益' },
      { name: '闪耀鹅', uid: '123', slot: 0, known: true, score: 81, effect: '牧场经验' },
    ], available: [{ uid: '123', name: '闪耀鹅', known: true, slot: 0 }] },
  } });
  let reads = 0;
  f.read(async () => { reads++; return { data: { ok: true, data: snapshot() } }; });
  f.store.state = snapshot();
  f.store.view = 'shine';
  await h.flush();
  const text = () => h.textOf(f.root).replace(/\s+/g, '');
  assert.match(text(), /现有闪耀动物.*闪耀鸭.*已放置.*闪耀鹅.*已入库/);
  assert.match(text(), /本轮培育次数已用完/);
  assert.equal(button(f.root, '放置装扮'), undefined);
  assert.doesNotMatch(text(), /放置闪耀鹅|请刷新后核对|本轮无可用次数|在培育所获得幼崽/);
  f.store.preparing = true;
  elapsed += 65000;
  t.mock.timers.tick(65000);
  await h.flush();
  assert.equal(reads, 0);
  f.store.preparing = false;
  elapsed += 2000;
  t.mock.timers.tick(2000);
  await h.flush();
  assert.equal(reads, 1);
  elapsed += 130000;
  t.mock.timers.tick(130000);
  await h.flush();
  assert.equal(reads, 1);
  assert.equal(f.posts.length, 0);
}
test('松果及点券为零时展示成体，缺项只读且同一次浏览仅自动补读一次', t => checkPartialShineDisplay(t, false));
test('已有跨日计时也会先补读一次缺项的装扮清单', t => checkPartialShineDisplay(t, true));

test('牧场任务入口按解锁和完成状态定位棚或牧草机，切换页面不提交升级', async () => {
  const f = fixture();
  await h.flush();
  const facility = { id: '42', name: '牧草机', active: true, moduleType: 8, level: 3, maxLevel: 10, capacity: 10 };
  const task = { desc: '牧草机升至4级', id: '300057', upgradeFacilityModuleType: 8, upgradeFacilityLevel: 4,
    progress: '3', total: '4', unlocked: true, claimed: false, canClaim: false, rewards: [] };
  const target = { desc: '等级提升至90级', id: '300159', ranchLevelTarget: 90,
    progress: '89', total: '90', unlocked: true, claimed: false, canClaim: false, rewards: [] };
  const shed = { ...facility, id: '48', moduleType: 7, level: 9, name: '棚' };
  const upgrade = { ...task, id: '300152', desc: '棚升至10级', upgradeFacilityModuleType: 7, upgradeFacilityLevel: 10,
    progress: '9', total: '10', unlocked: false };
  let stock = { ...state(), facilities: [facility, shed], tasks: [task, target, upgrade] };
  f.read(async () => ({ data: { ok: true, data: stock } }));
  h.click(button(f.root, '牧场任务')); await h.flush();
  assert.equal(button(f.root, '前往棚升级'), undefined);
  assert(h.findAll(f.root, node => node.tag === 'progress').some(node => Number(node.props.max) === 90 && Number(node.props.value) === 89));
  h.click(button(f.root, '前往牧草机升级')); await h.flush();
  assert.equal(f.store.view, 'animals');
  stock = { ...stock, tasks: [{ ...task, canClaim: true }, { ...upgrade, unlocked: true }] };
  h.click(button(f.root, '牧场任务')); await h.flush();
  assert.equal(button(f.root, '前往牧草机升级'), undefined);
  h.click(button(f.root, '前往棚升级')); await h.flush();
  assert.equal(f.store.view, 'animals');
  assert.equal(f.posts.length, 0);
});

test('闪耀兔子从生产期转入成熟期，保留已完成产次和供草状态', async t => {
  const f = fixture();
  t.after(() => { h.render(null, f.root); });
  await h.flush();
  const rabbit = {
    id: 3, ranchId: '11', slot: 1, name: '闪耀兔子', animalId: '60004',
    shineCubId: '67004', shineFromScene: true, stage: 3, producing: true,
    produceCount: 1, maxProduceCount: 2, canProduce: false, canHarvest: false,
  };
  const animals = [rabbit];
  f.store.state = {
    ...state(), level: 26, animals,
    facilities: [{ active: true, id: '11', moduleType: 6, ranch: { husbandryType: 1, capacity: 1, count: 1, animals, openSlots: 0 } }],
    shine: {
      unlocked: true, animals: [], remaining: { pine: 3, coupons: 3, pineTotal: 3 },
      display: { used: 0, limit: 3, readOnly: true, effects: [], entries: [], available: [] },
    },
  };
  f.store.view = 'shine';
  await h.flush();
  const text = () => h.textOf(f.root).replace(/\s+/g, '');
  const update = async values => {
    Object.assign(f.store.state.animals[0], values);
    await h.flush();
  };
  assert.match(text(), /闪耀兔子1号窝位生产期.*生产1\/2/);
  await update({ stage: 4, producing: false, grassBlocked: true, produceCount: 2 });
  assert.match(text(), /闪耀兔子1号窝位成熟期·牧草受限.*生产2\/2/);
  assert.equal(button(f.root, '开始生产 × 1'), undefined);
  await update({ stage: 5, canHarvest: true, grassBlocked: false });
  assert.match(text(), /闪耀兔子1号窝位可收获.*生产2\/2/);
  for (const invalid of [{ produceCount: null }, { produceCount: -1 }, { produceCount: 3 }, { produceCount: 2, maxProduceCount: 0 }]) {
    await update(invalid);
    assert.doesNotMatch(text(), /生产(?:null|-?\d+)\//);
  }
  await update({ stage: 2, canHarvest: false, maxProduceCount: 2 });
  assert.doesNotMatch(text(), /生产2\/2/);
  assert.equal(f.posts.length, 0);
});

test('在养和入库分开，次数耗尽、窝舍满与部分装扮均不隐藏窝舍的闪耀兔子', async t => {
  const f = fixture();
  t.after(() => { h.render(null, f.root); });
  await h.flush();
  const animals = [
    { id: 3, ranchId: '11', animalId: '60004', slot: 1, name: '闪耀兔子', stage: 1, mutation: { mutation_type: 0 },
      shineCubId: '67004', shineFromScene: true, infantReadyAtMs: '1797708122590' },
    { id: 4, ranchId: '11', slot: 2, name: '兔子', canProduce: true },
  ];
  const entries = ['闪耀兔子', '闪耀火鸡', '闪耀火鸡'].map((name, i) => ({
    name, slot: 0, uid: String(91 + i), known: true, score: 300 + i,
  }));
  f.store.state = { ...state(), level: 26, animals, serverTime: 1797704534000, facilities: [
    { active: true, id: '11', moduleType: 6, ranch: { husbandryType: 1, capacity: 2, count: 2, animals, openSlots: 0 } },
  ], shine: { unlocked: true, animals: [], remaining: { pine: 0, coupons: 0, pineTotal: 3, resetAt: 1797739200000 },
    display: { used: 0, limit: 3, readOnly: true, effects: [], entries, available: [] } } };
  f.store.view = 'shine';
  await h.flush();
  const text = () => h.textOf(f.root).replace(/\s+/g, '');
  assert.match(text(), /待放养0在养闪耀1窝舍空位0.*闪耀兔子1号窝位幼崽期/);
  assert.match(text(), /已入库≥3已放置—装扮不计入在养数量/);
  assert.equal(button(f.root, '开始生产 × 1'), undefined);
  assert.equal(button(f.root, '放置装扮'), undefined);
  Object.assign(f.store.state.animals[0], {
    stage: 3, producing: true, grassBlocked: true, canProduce: false, produceCount: 1, maxProduceCount: 2,
  });
  f.store.state.grass = '0';
  f.store.state.facilities.push({ id: '12', name: '牧草机', active: true, moduleType: 8, feed: { count: 46, remainingSec: '13215' } });
  await h.flush();
  assert.match(text(), /生产期·牧草受限.*生产1\/2/);
  assert.match(text(), /牧草机余量46份.*背包0份/);
  assert.ok(button(f.root, '查看供草设置'));
  assert.doesNotMatch(text(), /动物已停止|牧草机已空|补种中/);
  f.store.state.facilities[1].feed.count = 0;
  await h.flush();
  assert.match(text(), /牧草机余量0份/);
  f.store.state.facilities[1].feed = null;
  await h.flush();
  assert.doesNotMatch(text(), /牧草机余量0份/);
  f.store.state.animals[0].grassBlocked = false;
  await h.flush();
  assert.equal(button(f.root, '查看供草设置'), undefined);
  f.store.state.animals[0].shineConflict = true;
  await h.flush();
  assert.match(text(), /在养闪耀—.*窝舍记录不完整/);
  assert.doesNotMatch(text(), /1号窝位|在养闪耀0/);
  assert.equal(f.posts.length, 0);
});

test('展示位缓存只余两秒，按剩余时间读一次；满产不假设礼包到账', async t => {
  const f = fixture();
  await h.flush();
  t.after(() => { h.render(null, f.root); });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let elapsed = 0, reads = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const start = Date.UTC(2026, 11, 18, 9);
  const display = full => ({ ...state(), animals: [], serverTime: start + (full ? 41000 : 0), shine: {
    unlocked: true, animals: [], gifts: '0',
    nextChange: full ? undefined : { at: start + 38000, remainingMs: 2000 },
    display: { available: [], effects: [], used: 1, limit: 3, entries: [
      { name: '闪耀鸭', uid: '', slot: 1, known: true, score: 560,
        production: { count: full ? 2 : 1, nextAt: full ? null : start + 38000, intervalMs: 14400000 } },
    ] },
  } });
  f.read(async () => { reads++; return { data: { ok: true, data: display(true) } }; });
  f.store.state = display(false);
  f.store.view = 'shine';
  await h.flush();
  const text = () => h.textOf(f.root).replace(/\s+/g, '');
  assert.match(text(), /展示产出×100:00:02/);
  elapsed = 3999;
  t.mock.timers.tick(3999);
  await h.flush();
  assert.equal(reads, 0);
  elapsed++;
  t.mock.timers.tick(1);
  await h.flush();
  assert.equal(reads, 1);
  assert.match(text(), /展示产出×2产出已满/);
  assert.match(text(), /背包内的闪耀礼包×0/);
  elapsed += 15000000;
  t.mock.timers.tick(15000000);
  await h.flush();
  assert.equal(reads, 1);
  assert.equal(f.posts.length, 0);
});

test('每日上限切回跟随游戏，保留原好友和今天的占用量', async () => {
  const f = fixture({ friendMosquito: true, mosquitoTarget: '73', mosquitoDailyLimit: 2 });
  await h.flush();
  const form = h.findAll(f.root, node => node.tag === 'form')[0];
  const input = text => h.findAll(form, node => node.tag === 'label' && h.textOf(node).trim() === text)
    .flatMap(el => h.findAll(el, node => node.tag === 'input'))[0];
  assert.ok(input('每日上限（次）'));
  input('按游戏剩余次数').props['onUpdate:modelValue'](true);
  await h.flush();
  assert.equal(input('每日上限（次）'), undefined);
  assert.match(h.textOf(form), /自动跟随游戏总额度/);
  form.props.onSubmit({ preventDefault() {} });
  await h.flush();
  const saved = f.posts.find(row => row.url.endsWith('/automation'));
  assert.equal(saved.body.mosquitoDailyLimit, 0);
  assert.equal(saved.body.mosquitoTarget, '73');
  assert.equal(saved.body.friendMosquito, true);
});

test('跨日补读真实次数，展示已满也不推算背包礼包或重复请求', async t => {
  const f = fixture();
  await h.flush();
  t.after(() => { h.render(null, f.root); });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const start = Date.UTC(2026, 11, 24, 15, 59, 30);
  const snapshot = reset => ({ ...state(), serverTime: start + (reset ? 32000 : 0), animals: [],
    shine: { unlocked: true, animals: [], gifts: '0',
      remaining: { pine: reset ? 2 : 0, pineTotal: 3, coupons: reset ? 1 : 0, resetAt: start + 30000 + (reset ? 86400000 : 0) },
      nextChange: { at: start + 30000 + (reset ? 86400000 : 0), remainingMs: reset ? 86398000 : 1000 },
      display: { available: [], effects: [], used: 1, limit: 3, entries: [
        { name: '闪耀鸭', uid: '', slot: 1, known: true, score: 560, production: { count: 2, nextAt: null, intervalMs: 14400000 } },
      ] },
    } });
  let reads = 0;
  f.read(async (_url, config) => {
    assert.equal(config.params.view, 'shine');
    reads++;
    return { data: { ok: true, data: snapshot(true) } };
  });
  f.store.state = snapshot(false);
  f.store.view = 'shine';
  await h.flush();
  const text = () => h.textOf(f.root).replace(/\s+/g, '');
  assert.match(text(), /本轮培育次数已用完/);
  assert.match(text(), /培育次数.*到点自动刷新/);
  t.mock.timers.tick(2999); await h.flush();
  assert.equal(reads, 0);
  f.store.quote = { id: 'existing', label: '确认中', costItems: [], expectedRewards: [] };
  t.mock.timers.tick(1000); await h.flush();
  assert.equal(reads, 0);
  f.store.quote = null;
  await h.flush();
  assert.equal(reads, 1);
  assert.match(text(), /松果次数2\/3额外点券次数1/);
  assert.doesNotMatch(text(), /本轮培育次数已用完/);
  assert.match(text(), /展示产出×2产出已满/);
  assert.match(text(), /背包内的闪耀礼包×0/);
  t.mock.timers.tick(90000); await h.flush();
  assert.equal(reads, 1);
  assert.equal(f.posts.length, 0);
});

test('装扮补读等到跨日后才解除确认时，合并为一次读取', async t => {
  const f = fixture();
  await h.flush();
  t.after(() => { h.render(null, f.root); });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let elapsed = 0, reads = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const view = { ...state(), animals: [], serverTime: 10000, shine: {
    unlocked: true, animals: [], remaining: { pine: 0, pineTotal: 3, coupons: 0, resetAt: 80000 },
    nextChange: { at: 80000, remainingMs: 70000 }, display: null,
  } };
  f.read(async () => { reads++; return { data: { ok: true, data: state() } }; });
  f.store.state = view;
  f.store.view = 'shine';
  f.store.quote = { id: 'existing', label: '确认中', costItems: [], expectedRewards: [] };
  await h.flush();
  elapsed = 75000;
  t.mock.timers.tick(elapsed); await h.flush();
  assert.equal(reads, 0);
  f.store.quote = null;
  await h.flush();
  t.mock.timers.tick(80000); await h.flush();
  assert.equal(reads, 1);
  assert.equal(f.posts.length, 0);
});

test('满窝无在养时首屏列出实际占位和展示，不把部分装扮当作零', async t => {
  const f = fixture();
  t.after(() => { h.render(null, f.root); });
  await h.flush();
  const animals = [
    { id: 71, slot: 1, name: '鸭', stage: 1, ranchId: '11', animalId: '60002' },
    { id: 72, slot: 2, name: '巨大鹅', stage: 3, ranchId: '11', animalId: '60003', mutation: { mutation_type: 1 } },
  ];
  f.store.state = { ...state(), animals, serverTime: Date.now(), level: 30, facilities: [
    { active: true, moduleType: 6, id: '11', ranch: { animals, count: 2, capacity: 2, openSlots: 0, husbandryType: 1 } },
  ], shine: { unlocked: true, animals: [], gifts: '0', coopCheck: { complete: true, recovered: 0 },
    display: { entries: [{ known: false, slot: 1, name: '闪耀兔子', itemId: '2060004' }], readOnly: true, used: 1, effects: [], available: [] } } };
  f.store.view = 'shine';
  await h.flush();
  const text = () => h.textOf(f.root).replace(/\s+/g, '');
  assert.match(text(), /在养闪耀0窝舍空位0.*展示中≥1.*已入库—/);
  assert.match(text(), /窝舍明细.*2\/2.*1号位鸭幼崽期.*2号位巨大鹅生产期/);
  assert.match(text(), /闪耀兔子.*未返回成色.*已放置/);
  assert.doesNotMatch(text(), /闪耀兔子.*0分|已入库0|领取闪耀礼包/);
  assert.equal(button(f.root, '放置装扮'), undefined);
  f.store.state.shine.coopCheck.complete = false;
  await h.flush();
  assert.match(text(), /在养闪耀—窝舍空位—.*窝舍记录不完整/);
  assert.doesNotMatch(text(), /窝舍明细.*2\/2/);
  assert.equal(f.posts.length, 0);
});

test('部分装扮按来源显示展示位编号，三位都能确认时报告满位，不补写空缺', async t => {
  const f = fixture();
  t.after(() => h.render(null, f.root));
  await h.flush();
  const entries = ['闪耀鸭', '闪耀鹅', '闪耀兔子'].map((name, i) => ({ name, slot: i + 1, known: false }));
  f.store.state = { ...state(), level: 26, animals: [], shine: {
    unlocked: true, remaining: { pine: 0, pineTotal: 3, coupons: 0 }, animals: [],
    display: { used: 3, limit: 3, readOnly: true, effects: [], entries, available: [],
      slotSources: { panel: [], scene: [1, 2, 3] } },
  } };
  f.store.view = 'shine';
  await h.flush();
  const text = () => h.textOf(f.root).replace(/\s+/g, '');
  assert.match(text(), /展示中3.*已入库—.*已放置3/);
  assert.match(text(), /装扮清单未列出.*进场记录1、2、3号位/);
  assert.match(text(), /闪耀鸭.*1号位.*闪耀鹅.*2号位.*闪耀兔子.*3号位/);
  assert.doesNotMatch(text(), /3号位.*0分|已入库0/);
  assert.equal(button(f.root, '放置装扮'), undefined);
  Object.assign(f.store.state.shine.display, { used: 0, entries: [], slotSources: { panel: [2], scene: null } });
  await h.flush();
  assert.match(text(), /装扮清单2号位.*进场记录未返回/);
  assert.match(text(), /没有可核实的成体/);
  assert.doesNotMatch(text(), /收获闪耀动物后|已放置0|已入库0/);
  assert.equal(button(f.root, '放置装扮'), undefined);
  assert.equal(f.posts.length, 0);
});

test('已放置三件只有两条明细时，逐件列出剩余加成，保留大位号，刷新后以实际明细替换', async t => {
  const f = fixture();
  t.after(() => h.render(null, f.root));
  await h.flush();
  const entries = [
    { name: '闪耀鹅', known: true, slot: 8, colorName: '蓝晶', score: 80 },
    { name: '闪耀火鸡', known: true, slot: 14, colorName: '紫晶', score: 32 },
    { name: '闪耀鸭', known: true, slot: 0, colorName: '蓝晶', score: 24, uid: '52' },
  ];
  f.store.state = { ...state(), level: 32, animals: [], shine: {
    unlocked: true, remaining: { pine: 1, pineTotal: 3, coupons: 0 }, animals: [], gifts: '0',
    display: { used: 3, limit: 3, unnamed: 1, readOnly: true, entries, available: [],
      effects: [{ name: '牧场经验', colorName: '紫晶', value: 200, count: 1 },
        { name: '生长提速', colorName: '蓝晶', value: 560, count: 2 }],
      slotSources: { panel: [14, 8, 8], scene: [8, 14] } },
  } };
  f.store.view = 'shine';
  await h.flush();
  const text = () => h.textOf(f.root).replace(/\s+/g, '');
  assert.match(text(), /装扮清单8、14号位.*进场记录8、14号位/);
  assert.match(text(), /8号位.*14号位.*蓝晶.*生长提速.*未返回品种.*闪耀鸭.*已入库/);
  assert.match(text(), /已入库≥1已放置3/);
  const missing = text().split('14号位').at(-1).split('闪耀鸭')[0];
  assert.match(missing, /闪耀动物蓝晶生长提速·未返回品种已放置/);
  assert.doesNotMatch(missing, /号位|分|展示产出|可领礼包/);
  assert.equal(button(f.root, '放置装扮'), undefined);
  const display = f.store.state.shine.display;
  display.entries[0].colorName = '';
  await h.flush();
  assert.match(text(), /未返回品种/);
  assert.equal(text().split('14号位').at(-1).split('闪耀鸭')[0], '闪耀动物未返回品种已放置（加成记录）');
  display.entries[0].colorName = '蓝晶';
  display.entries.splice(2, 0, { name: '闪耀兔子', known: true, slot: 17, colorName: '蓝晶', score: 56 });
  Object.assign(display, { unnamed: 0, slotSources: { panel: [8, 14, 17], scene: [8, 14, 17] } });
  await h.flush();
  assert.match(text(), /闪耀兔子.*17号位.*闪耀鸭.*已入库/);
  assert.doesNotMatch(text(), /未返回品种/);
  assert.equal(f.posts.length, 0);
});

test('加成独立于背包，无位号的展示保留满产信息，无法确定位置的动物不混入库存', async t => {
  const f = fixture();
  t.after(() => h.render(null, f.root));
  await h.flush();
  const entries = ['闪耀兔子', '闪耀火鸡', '闪耀火鸡'].map((name, i) => ({
    name, slot: 0, uid: String(i + 1), known: true, score: i + 80,
  }));
  f.store.state = { ...state(), level: 32, animals: [], shine: {
    unlocked: true, remaining: { pine: 1, pineTotal: 3, coupons: 0 }, animals: [], gifts: '0',
    display: { used: 3, limit: 3, unnamed: 3, readOnly: true, entries, available: [],
      effects: [{ name: '牧场经验', colorName: '紫晶', value: 400, count: 2 },
        { name: '生长提速', colorName: '蓝晶', value: 200, count: 1 }],
      slotSources: { panel: [], scene: [] } },
  } };
  f.store.view = 'shine';
  await h.flush();
  const text = () => h.textOf(f.root).replace(/\s+/g, '');
  assert.match(text(), /展示中3已入库≥3/);
  assert.match(text(), /已放置3.*其中3件缺少动物明细/);
  assert.match(text(), /紫晶牧场经验\+4%·2件.*蓝晶生长提速\+2%·1件/);
  assert.doesNotMatch(text(), /已放置·|展示产出×|可领礼包/);
  const display = f.store.state.shine.display;
  display.unnamed = 2;
  display.entries.push({ name: '闪耀鸭', slot: 0, unnumbered: true, known: true, score: 88,
    production: { count: 2, nextAt: null, intervalMs: 14400000 } });
  display.entries.push({ name: '闪耀鹅', slot: 0, locationUnknown: true, known: true, score: 71 });
  await h.flush();
  assert.match(text(), /展示中3已入库≥3/);
  assert.match(text(), /闪耀鸭.*已放置·未返回位号.*展示产出×2.*产出已满.*闪耀鹅.*未返回位置/);
  assert.doesNotMatch(text(), /0号位|已入库≥4|已入库≥5/);
  assert.equal(button(f.root, '放置装扮'), undefined);
  Object.assign(display, { entries: [], effectConflict: true, effects: [], used: 0, unnamed: 0 });
  await h.flush();
  assert.match(text(), /加成与摆放记录不一致/);
  assert.doesNotMatch(text(), /可领礼包|已放置0|0号位|已入库0/);
  assert.equal(f.posts.length, 0);
});

test('出售明细区分同名的闪耀与普通产物，确认前可核对来源、数量和报价', async () => {
  const f = fixture(); await h.flush();
  f.read(async () => ({ data: { ok: true, data: { ...state(), inventory: [
    { id: '1060004', uid: '501', name: '小兔崽', count: '3', canSell: true, shineSource: '闪耀兔子', sellPrices: [{ name: '金券', count: '7' }] },
    { id: '1060004', uid: '502', name: '小兔崽', count: '8', canSell: true, sellPrices: [{ name: '金券', count: '5' }] },
    { id: '2060004', uid: '503', name: '兔子', count: '1', canSell: false },
  ] } } }));
  await f.store.refresh();
  assert.equal((h.textOf(f.root).match(/来自闪耀兔子/g) || []).length, 1);
  assert.match(h.textOf(f.root), /金券×7/);
  f.prepare(async () => ({ data: { ok: true, data: { id: 'review', label: '出售牧场产物', count: 1,
    costItems: [{ name: '小兔崽', count: '3', shineSource: '闪耀兔子' }], expectedRewards: [{ name: '金券', count: '21' }], validForMs: 60000 } } }));
  h.click(button(f.root, '出售 3 件')); await h.flush();
  assert.equal(f.posts.at(-1).body.input.uid, '501');
  assert.match(h.textOf(f.root), /小兔崽（来自闪耀兔子） × 3/);
  assert.equal(f.posts.filter(post => post.url.endsWith('/operate')).length, 0);
});

function harvestPanel(withAnimals = true, revise = () => {}) {
  const pending = [{ slot: 2, identity: '2:duck', count: 2, nextAt: null }, { slot: 1, identity: '1:turkey', count: 1, nextAt: 1797900000000 }];
  const f = fixture({ harvest: true }, { ...state(), animals: withAnimals ? [{ id: 7, ranchId: '11', canHarvest: true }] : [], giftSlots: pending });
  let current;
  f.prepare(() => {
    const { action, input } = f.posts.at(-1).body;
    const gift = pending.find(row => row.slot === input.slot);
    const q = { id: gift ? `free-${gift.slot}` : 'ordinary', action, gift: gift && { ...gift }, label: gift ? '领取闪耀礼包' : '收获动物', count: 1,
      costItems: [], expectedRewards: gift ? [{ id: '300001', name: '闪耀礼包', count: String(gift.count) }] : [], validForMs: 60000 };
    revise(q);
    current = q;
    return { data: { ok: true, data: q } };
  });
  f.operate(() => ({ data: { ok: true, data: { id: current.id, action: current.action, outcome: 'confirmed',
    completed: 1, rewards: current.expectedRewards, snapshot: state() } } }));
  f.operations = () => f.posts.filter(row => row.url.endsWith('/operate')).map(row => row.body.quoteId);
  return f;
}

test('一键收获同一确认单包含闪耀礼包，普通收获和多个展示位各操作一次，只有礼包也可领', async () => {
  for (const ordinary of [true, false]) {
    const f = harvestPanel(ordinary);
    await h.flush();
    const collect = button(f.root, '一键收获');
    assert.equal(collect.props.disabled, false);
    h.click(collect);
    await h.flush();
    assert.deepEqual(f.operations(), []);
    assert.match(h.textOf(f.root), /1 号位闪耀礼包 × 1/);
    h.click(button(f.root, '确认执行'));
    await h.flush();
    assert.deepEqual(f.operations(), [...(ordinary ? ['ordinary'] : []), 'free-2', 'free-1']);
    assert.equal(f.store.operating, false);
    assert.equal(f.store.quote, null);
  }
});

test('一键收获的闪耀礼包批次有变化或出现费用时撤销子单，已经确认的货架不重发', async () => {
  for (const change of [
    q => { q.gift.count = 1; }, q => { q.gift.identity = '2:goose'; },
    q => { q.expectedRewards[0].count = '1'; }, q => { q.costItems = [{ id: '1002', count: '1' }]; },
    q => { q.gift.slot = 3; }, q => { q.action = 'sell'; },
  ]) {
    const f = harvestPanel(true, (q) => { if (q.gift) change(q); });
    await h.flush();
    h.click(button(f.root, '一键收获'));
    await h.flush();
    assert.equal(await f.store.execute(), false);
    assert.deepEqual(f.operations(), ['ordinary']);
    assert.deepEqual(f.posts.filter(x => x.url.endsWith('/cancel')).map(x => x.body.quoteId), ['free-2']);
    assert.match(f.store.error, /停止领取/);
    assert.equal(f.store.result.id, 'ordinary');
    assert.equal(f.store.operating, false);
  }
});

test('一键收获闪耀礼包中途切号、场景未恢复、回执丢失或确认过期时不再领其他位', async () => {
  for (const alternative of ['switch', 'lost', 'expired', 'replayed', 'session']) {
    const f = harvestPanel();
    await h.flush();
    h.click(button(f.root, '一键收获'));
    await h.flush();
    const initial = f.store.quote;
    f.operate(() => {
      if (alternative === 'switch') f.mount('account-b');
      if (alternative === 'lost') throw new Error('timeout');
      if (alternative === 'expired') initial.deadline = -1;
      return { data: { ok: true, data: { id: 'ordinary', action: 'harvest', outcome: 'confirmed',
        sceneRecoveryRequired: alternative === 'session', replayed: alternative === 'replayed', snapshot: state() } } };
    });
    assert.equal(await f.store.execute(), false, alternative);
    await h.flush();
    assert.deepEqual(f.operations(), ['ordinary'], alternative);
    assert.equal(f.posts.filter(row => row.url.endsWith('/prepare')).length, 1, alternative);
  }
});

test('从闪耀展示位手动领取只预览选中位，不碰另一位和普通动物', async () => {
  const f = harvestPanel();
  await h.flush();
  f.store.state.shine = { unlocked: true, animals: [], gifts: '3', display: { available: [], used: 2, limit: 3, effects: [],
    entries: f.store.state.giftSlots.map(gift => ({ slot: gift.slot, known: true, name: '闪耀鸭', score: 100,
      production: { count: gift.count, nextAt: null, intervalMs: 14400000 } })) } };
  f.store.view = 'shine';
  await h.flush();
  const text = h.textOf(f.root).replace(/\s+/g, '');
  assert.match(text, /背包内的闪耀礼包×3/);
  assert.match(text, /展示位待领3个/);
  h.click(button(f.root, '领取闪耀礼包 × 1'));
  await h.flush();
  assert.deepEqual(f.operations(), []);
  assert.deepEqual(f.posts.at(-1).body, { action: 'claimShineGift', input: { slot: 1 } });
  await f.store.execute();
  assert.deepEqual(f.operations(), ['free-1']);
});

test('缺少数量的旧确认单不显示 NaN，包含闪耀礼包时区分礼包个数和展示位', async () => {
  const f = harvestPanel();
  await h.flush();
  assert.match(h.textOf(f.root).replace(/\s+/g, ''), /包含2个展示位的3个闪耀礼包/);
  f.store.quote = { id: 'existing', label: '确认中', costItems: [], expectedRewards: [] };
  await h.flush();
  assert.doesNotMatch(h.textOf(f.root), /NaN|undefined/);
});

function canPanelRooms() {
  const snapshot = state();
  snapshot.facilities = ['11', '9007199254740993', '9007199254740995'].map((id, i) => ({
    id, name: i ? '动物棚' : '动物窝', level: 2, moduleType: i ? 7 : 6, active: i !== 2,
    ranch: { id, husbandryType: i ? 2 : 1, count: 0, capacity: 3, animals: [], shelves: [] },
  }));
  return snapshot;
}

const initialCanRule = { enabled: true, canEnabled: true, canRanchId: '11', canStage: 2, canBucketId: '7003',
  canDailyMinutes: 100, canReserveMinutes: 5, canRefill: true, canRefillDailyLimit: 2, canRefillReserve: 1 };

test('多栏罐头面板添加自动选中另一处已建栏舍，可以独立选阶段且只在保存时写入', async () => {
  const f = fixture(initialCanRule, canPanelRooms());
  await h.flush();
  const field = name => h.findAll(f.root, node => node.props.name === name)[0];
  assert.ok(!field('canAdditionalRanch0'));
  h.click(button(f.root, '添加栏舍'));
  await h.flush();
  assert.equal(button(f.root, '添加栏舍'), undefined);
  assert.match(h.textOf(f.root), /已选 2 个栏舍/);
  assert.equal(h.findAll(field('canRanchId'), node => node.tag === 'option' && node.props.disabled && node.props.value === '9007199254740993').length, 1);
  assert.equal(h.findAll(field('canAdditionalRanch0'), node => node.tag === 'option').length, 2);
  field('canAdditionalStage0').props['onUpdate:modelValue'](3);
  await h.flush();
  assert.equal(f.posts.length, 0);
  h.findAll(f.root, node => node.tag === 'form')[0].props.onSubmit({ preventDefault() {} });
  await h.flush();
  const { body, config } = f.posts.at(-1);
  assert.equal(config.headers['x-account-id'], 'account-a');
  assert.deepEqual(JSON.parse(JSON.stringify(body.canAdditional)), [{ ranchId: '9007199254740993', stage: 3 }]);
  assert.deepEqual([body.canRanchId, body.canStage, body.canDailyMinutes, body.canRefillDailyLimit], ['11', 2, 100, 2]);
  assert.equal(f.posts.length, 1);
});

test('多栏罐头面板移除第一栏时保留下一栏和阶段，撤销草稿及切号不沿用未保存范围', async () => {
  const canAdditional = [{ ranchId: '9007199254740993', stage: 4 }];
  const f = fixture({ ...initialCanRule, canAdditional }, canPanelRooms());
  await h.flush();
  const remove = i => h.findAll(f.root, node => node.props['aria-label'] === `移除第 ${i} 个加速栏舍`)[0];
  h.click(remove(2));
  await h.flush();
  assert.ok(!remove(2));
  assert.equal(canAdditional.length, 1);
  f.mount('account-b');
  await h.flush();
  assert.ok(remove(2));
  h.click(remove(1));
  await h.flush();
  h.findAll(f.root, node => node.tag === 'form')[0].props.onSubmit({ preventDefault() {} });
  await h.flush();
  const saved = f.posts.at(-1);
  assert.equal(saved.config.headers['x-account-id'], 'account-b');
  assert.equal(saved.body.canRanchId, '9007199254740993');
  assert.equal(saved.body.canStage, 4);
  assert.equal(saved.body.canAdditional.length, 0);
  assert.equal(f.posts.length, 1);
});

test('多栏罐头已保存目标暂不可用时显示原选择，不会把别的栏舍补进来', async () => {
  const canAdditional = [{ ranchId: '44', stage: 3 }];
  const f = fixture({ ...initialCanRule, canAdditional }, canPanelRooms());
  await h.flush();
  assert.match(h.textOf(f.root), /已保存的栏舍（当前不可用）/);
  h.findAll(f.root, node => node.tag === 'form')[0].props.onSubmit({ preventDefault() {} });
  await h.flush();
  assert.deepEqual(JSON.parse(JSON.stringify(f.posts.at(-1).body.canAdditional)), canAdditional);
});

test('自种只代表需要牧草，不冒充已播种。种子预算为零时说明只用库存，已有用量按当天余额计算', async () => {
  const f = fixture({ enabled: true, growGrass: true, smartFeed: true, grassSeedDailyGold: 0 });
  await h.flush();
  const text = () => h.textOf(f.root).replace(/\s+/g, '');
  f.store.automation.forage = { ready: true, stored: 46, active: true };
  await h.flush();
  assert.match(text(), /上次储备46份.*达到补种条件/);
  assert.match(text(), /只用库存种子/);
  assert.doesNotMatch(text(), /补种中/);
  const budget = h.findAll(f.root, n => n.tag === 'input' && n.props.name === 'grassSeedDailyGold')[0];
  assert.ok(budget);
  budget.props['onUpdate:modelValue'](80);
  f.store.automation.usage = { 'forage:1001': 20 };
  await h.flush();
  assert.match(text(), /当日购种预算余60金币/);
  f.store.automation.usage = { 'forage:1001': 100 };
  await h.flush();
  assert.match(text(), /今日购种预算已用完/);
  assert.equal(f.posts.length, 0);
});

function pastureView(empty = false) {
  const ends = Date.UTC(2026, 10, 2, 21, 4, 3);
  const animals = [{ id: 1, ranchId: '10', name: '闪耀鹅', slot: 1, shineCubId: '67003', stage: 3,
    grassBlocked: true, produceCount: 1, maxProduceCount: 2, producing: true }];
  const clock = empty ? undefined : { at: ends, remainingMs: 3000 };
  return {
    ...state(), grass: '0', serverTime: empty ? ends + 2000 : ends - 40000, level: 26, animals, feedChange: clock,
    facilities: [
      { id: '10', name: '窝', active: true, moduleType: 6, ranch: { capacity: 1, count: 1, husbandryType: 1, animals, shelves: [], hazards: [] } },
      { id: '11', name: '牧草机', active: true, moduleType: 8, capacity: 400, feed: { count: empty ? 0 : 15, status: 2, remainingSec: empty ? '0' : '40' } },
    ],
    shine: { unlocked: true, animals: [], nextChange: clock, display: { used: 0, limit: 3, effects: [], entries: [], available: [] } },
  };
}

test('供草两页按缓存扣过的耗尽时间只读一次，明确自种零预算和实际余量', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const view of ['animals', 'shine']) {
    const f = fixture({ enabled: true, smartFeed: true, growGrass: true, grassSeedDailyGold: 0 });
    t.after(() => h.render(null, f.root));
    await h.flush();
    const reads = [];
    f.read(async (_url, config) => {
      reads.push(config.params.view);
      return { data: { ok: true, data: pastureView(true) } };
    });
    f.store.state = pastureView();
    f.store.view = view;
    await h.flush();
    const text = () => h.textOf(f.root).replace(/\s/g, '');
    assert.match(text(), /预计.*05:04:03.*耗尽/);
    assert.match(text(), /只用库存种子.*不购种.*不买成品牧草/);
    assert.ok(button(f.root, '查看供草设置'));
    assert.doesNotMatch(text(), /补种中|牧草机已空|购买成功/);
    t.mock.timers.tick(2999); await h.flush();
    assert.equal(reads.length, 0);
    t.mock.timers.tick(3001); await h.flush();
    assert.deepEqual(reads, [view === 'animals' ? 'overview' : view]);
    assert.doesNotMatch(text(), /05:04:03/);
    assert.match(text(), view === 'animals' ? /牧草机0\/400/ : /牧草机余量0份/);
    t.mock.timers.tick(120000); await h.flush();
    assert.deepEqual(reads, [view === 'animals' ? 'overview' : view]);
    assert.equal(f.posts.length, 0);
    h.render(null, f.root);
  }
});

test('供草读数不覆盖确认框、切换中的账号或退出后的页面，取消确认后恢复单次读取', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const mode of ['quote', 'change', 'switch', 'remove', 'save', 'old']) {
    const f = fixture();
    await h.flush();
    let count = 0;
    f.read(async () => {
      count++;
      return { data: { ok: true, data: mode === 'old' ? pastureView() : pastureView(true) } };
    });
    f.store.state = pastureView();
    await h.flush();
    if (mode === 'quote') f.store.quote = { id: 'existing', label: '确认中', costItems: [], expectedRewards: [] };
    if (mode === 'change') f.store.view = 'shop';
    if (mode === 'switch') f.mount('account-b');
    if (mode === 'remove') h.render(null, f.root);
    if (mode === 'save') f.store.savingAutomation = true;
    await h.flush();
    count = 0;
    t.mock.timers.tick(10000); await h.flush();
    assert.equal(count, mode === 'old' ? 1 : 0, mode);
    if (mode === 'quote') {
      assert.equal(f.store.quote.id, 'existing');
      f.store.quote = null;
    }
    if (mode === 'save') f.store.savingAutomation = false;
    await h.flush(); t.mock.timers.tick(180000); await h.flush();
    assert.equal(count, ['quote', 'old', 'save'].includes(mode) ? 1 : 0, mode);
    assert.equal(f.posts.length, 0, mode);
    h.render(null, f.root);
  }
});

test('供草提示以已保存策略为准，实际清零、预算用完和金券补草分开显示', async t => {
  const f = fixture({ enabled: true, growGrass: true, smartFeed: true, grassSeedDailyGold: 500 });
  t.after(() => h.render(null, f.root));
  await h.flush(); f.store.state = pastureView(true);
  const text = () => h.textOf(h.findAll(f.root, node => node.props['data-feed-status'] != null)[0] || f.root).replace(/\s/g, '');
  await h.flush();
  assert.match(text(), /牧草机已空/);
  assert.match(text(), /每日购种上限500金币/);
  f.store.automation.usage = { 'forage:1001': '500' }; await h.flush();
  assert.match(text(), /今日购种预算已用完/);
  f.store.automation.forageOrderPending = true; await h.flush();
  assert.match(text(), /正在核对购种记录/);
  Object.assign(f.store.automation.policy, { growGrass: false, smartFeedThreshold: 20 }); await h.flush();
  assert.match(text(), /20份.*金券/);
  assert.doesNotMatch(text(), /正在核对购种记录/);
  f.store.automation.policy.enabled = false; await h.flush();
  assert.match(text(), /牧场自动化已暂停/);
  assert.doesNotMatch(text(), /余量不超过20份时先用背包牧草/);
  f.store.state.facilities[1].feed.status = 0; await h.flush();
  assert.doesNotMatch(text(), /牧草机已空/);
  assert.equal(f.posts.length, 0);
});

test('两份清单都确认中间位，缺少品种时仍按位展示礼包，不把加成或库存当成名字', async t => {
  const f = fixture();
  t.after(() => h.render(null, f.root));
  await h.flush();
  const entries = [
    { name: '闪耀鹅', known: true, slot: 8, colorName: '蓝晶', score: 80 },
    { name: '闪耀火鸡', known: true, slot: 14, colorName: '紫晶', score: 32 },
    { name: '闪耀鸭', known: true, slot: 0, colorName: '蓝晶', score: 24, uid: '52' },
  ];
  f.store.state = { ...state(), level: 32, animals: [], shine: {
    unlocked: true, animals: [], gifts: '0', display: { used: 3, limit: 3, unnamed: 1, readOnly: true, entries, available: [],
      effects: [{ name: '牧场经验', colorName: '紫晶', value: 200, count: 1 },
        { name: '生长提速', colorName: '蓝晶', value: 560, count: 2 }],
      slotSources: { panel: [8, 10, 14], scene: [14, 10, 8] } },
  } };
  f.store.view = 'shine';
  await h.flush();
  const text = () => h.textOf(f.root).replace(/\s+/g, '');
  assert.match(text(), /闪耀鹅.*8号位.*闪耀动物蓝晶生长提速·未返回品种.*10号位.*闪耀火鸡.*14号位/);
  assert.doesNotMatch(text(), /未分配位号|10号位展示产出/);
  const display = f.store.state.shine.display;
  display.slotSources.scene = [8, 11, 14];
  await h.flush();
  assert.doesNotMatch(text(), /已放置·10号位|已放置·11号位/);
  display.unnamed = 0;
  display.slotSources.scene = [8, 10, 14];
  display.entries.splice(1, 0, { name: '闪耀动物', known: false, animalId: '', slot: 10,
    production: { count: 2, intervalMs: 14400000, nextAt: null } });
  await h.flush();
  assert.match(text(), /闪耀动物蓝晶生长提速·未返回品种.*10号位.*展示产出×2.*产出已满.*闪耀火鸡/);
  const middle = display.entries[1];
  middle.reportedAdult = '巨大兔';
  middle.image = '/game-config/seed_images_named/2065004_official.png';
  await h.flush();
  assert.match(text(), /闪耀巨大兔蓝晶生长提速·按成体记录显示.*10号位.*展示产出×2.*产出已满/);
  assert.equal(h.findAll(f.root, n => n.tag === 'img' && n.props.src === middle.image).length, 1);
  assert.doesNotMatch(text(), /未返回品种|领取闪耀礼包/);
  Object.assign(middle, { name: '闪耀巨大兔', reportedAdult: undefined, animalId: '60004' });
  await h.flush();
  assert.match(text(), /闪耀巨大兔蓝晶生长提速已放置·10号位.*展示产出×2/);
  assert.doesNotMatch(text(), /未返回成色|未返回品种|生长提速·0分|领取闪耀礼包/);
  Object.assign(middle, { name: '闪耀兔子', score: 4800, tierName: '耀光', colorName: '蓝晶', effect: '生长提速' });
  await h.flush();
  assert.match(text(), /闪耀兔子蓝晶耀光生长提速·4800分.*10号位.*展示产出×2/);
  Object.assign(middle, { name: '闪耀巨大兔', score: 4812,
    production: { count: 1, intervalMs: 14400000, nextAt: 1797900000000 } });
  await h.flush();
  assert.match(text(), /闪耀鹅.*80分.*8号位.*闪耀巨大兔蓝晶耀光生长提速·4812分.*10号位.*展示产出×1.*闪耀火鸡.*32分.*14号位/);
  assert.doesNotMatch(text(), /未返回成色|品种明细不一致|领取闪耀礼包/);
  Object.assign(middle, { score: 0, tierName: '', colorName: '', effect: '' });
  await h.flush();
  assert.match(text(), /闪耀鹅.*80分.*8号位.*闪耀巨大兔蓝晶生长提速.*10号位.*展示产出×1.*闪耀火鸡.*32分.*14号位/);
  assert.doesNotMatch(text().split('闪耀巨大兔').at(-1).split('闪耀火鸡')[0], /\d+分/);
  assert.equal(button(f.root, '放置装扮'), undefined);
  assert.equal(f.posts.length, 0);
});

test('五色图鉴只标出本行汇总差异，缺次数不写未收集，其他行正常显示', async () => {
  const f = fixture();
  await h.flush();
  const shades = ['黄金', '紫晶', '蓝晶', '白晶', '黑晶'].map((name, i) =>
    ({ color: i + 1, name, count: i === 2 ? 3 : 0, score: i === 2 ? 4800 : 0, tier: i === 2 ? '耀光' : '' }));
  f.store.state = { ...state(), album: { unlocked: true, level: 5, points: 158, next: 160, entries: [
    { id: '2060004', name: '兔子', collected: 1, partial: true, reportedCollected: 4, shades },
    { id: '2060002', name: '鸭', collected: 1, shades },
  ] } };
  f.store.view = 'album';
  await h.flush();
  const text = h.textOf(f.root).replace(/\s+/g, '');
  assert.match(text, /5级积分158.*下一级160/);
  assert.match(text, /兔子明细1色.*蓝晶×3.*汇总4色.*4800分/);
  assert.doesNotMatch(text.split('兔子')[1].split('鸭')[0], /未收集/);
  assert.match(text, /鸭1\/5色.*未收集.*蓝晶×3/);
  assert.deepEqual(f.posts, []);
});
