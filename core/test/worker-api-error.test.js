const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const path = require('node:path'); const os = require('node:os'); const vm = require('node:vm');
const tmp = fs.realpathSync(os.tmpdir()); const prefix = path.resolve(tmp, 'farm-worker-milk-tea-');
assert.ok(prefix.startsWith(tmp + path.sep));
const dataDir = fs.mkdtempSync(prefix); process.env.FARM_DATA_DIR = dataDir;
test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
const { loadProto, types } = require('./fixtures/milk-tea-proto');
const { createScheduler, getSchedulerRegistrySnapshot } = require('../src/services/scheduler');
const { createWorkerManager } = require('../src/runtime/worker-manager');
const { createDataProvider } = require('../src/runtime/data-provider');
const { registerAdminMilkTeaActivityRoutes } = require('./fixtures/admin-milk-tea-activity-routes');
const { createActivityReadCache } = require('../src/controllers/activity-read-cache');
const rejectionOf = promise => promise.then(() => null, err => err);

// 固定营业 UTC 锚（与 milk-tea-operate.test.js 同源，2026-10-20T12:00:00Z）：
// 仅在测试依赖适配层为真实 milk-tea service 的三个入口注入固定 now（毫秒），
// 官方公告结算兜底（2026-11-14T16:00:00Z）相对该锚保持未来；真实
// service/proto codec/Worker handleApiCall/manager/provider/三路由与两种 wire
// 序列化全部保持原链路，不全局改 Date。
const ANCHOR_NOW_MS = Math.floor(Date.parse('2026-10-20T12:00:00Z') / 1000) * 1000;
function withFixedMilkTeaClock(service) {
  const now = () => ANCHOR_NOW_MS;
  return {
    ...service,
    getMilkTeaActivity: (options = {}) => service.getMilkTeaActivity({ ...options, now }),
    queryMilkTeaActivity: (kind, params = {}, deps = {}) => service.queryMilkTeaActivity(kind, params, { ...deps, now }),
    runManualMilkTeaAction: (action, input = {}, deps = {}) => service.runManualMilkTeaAction(action, input, { ...deps, now }),
  };
}

for (const wire of [value => JSON.parse(JSON.stringify(value)), value => structuredClone(value)]) test('festival refusal travels through real Worker, manager, provider and route as a business 400', async () => {
  await loadProto();
  const ws = { readyState: 1 }; const calls = []; const responses = [];
  const files = ['../src/utils/network', '../src/services/solar-calendar'].map(require.resolve); const old = files.map(file => [file, require.cache[file]]);
  require.cache[files[0]] = { exports: { getWs: () => ws, isConnected: () => true,
    getUserState: () => ({ gid: '701' }), sendMsgAsync: async (_service, method) => {
    calls.push(method); assert.equal(method, 'GetSolarTermsV2');
    return { body: types.GetSolarTermsV2Reply.encode({ server_time: Math.floor(Date.now() / 1000), events: [{ id: 401, direct_claimed: true }] }).finish() };
  } } }; delete require.cache[files[1]];
  const service = require(files[1]); const { manager, proc, workers, cleanup } = buildManagerHarness();
  try {
    const sandbox = { isRunning: true, loginReady: true, friendSyncPaused: false, getWs: () => ws, isConnected: () => true,
      sendToMaster: message => responses.push(message), log() {}, require: name => {
        if (name === '../services/solar-calendar') return service;
        if (name === '../services/operation-error-meta') return require('../src/services/operation-error-meta');
        throw new Error(`unexpected worker dependency: ${name}`);
      } };
    const entry = new vm.Script(extractWorkerApiSource()).runInContext(vm.createContext(sandbox));
    proc.send = message => { proc.sent.push(message); if (message.type === 'api_call') Promise.resolve().then(async () => { await entry.handleApiCall(wire(message)); proc.emitMessage(wire(responses.at(-1))); }); };
    workers['acct-1'].status = { connection: { connected: true } };
    const provider = createDataProvider({ workers, getAccounts: () => ({ accounts: [{ id: 'acct-1' }] }), callWorkerApi: manager.callWorkerApi });
    provider.getStatus = () => ({ connection: { connected: true } }); provider.isAccountRunning = async () => true;
    const routes = new Map();
    require('../src/controllers/admin-solar-calendar-routes').registerAdminSolarCalendarRoutes({ app: { get: (_url, fn) => routes.set('get', fn), post: (_url, fn) => routes.set('post', fn) }, provider, activityReader: createActivityReadCache(),
      getAccountIdFromRequest: () => 'acct-1', canAccessAccount: () => true, sendProviderError: (res, err) => res.status(502).json({ ok: false, error: err.message }) });
    let status = 200; let body; const res = { status: value => { status = value; return res; }, json: value => { body = value; } };
    await routes.get('post')({ body: { action: 'claim', input: { id: 401 } } }, res);
    assert.equal(status, 400); assert.equal(body.code, 'FESTIVAL_INELIGIBLE'); assert.deepEqual(calls, ['GetSolarTermsV2']);
  } finally { cleanup(); for (const [file, value] of old) { if (value) require.cache[file] = value; else delete require.cache[file]; } }
});
function extractWorkerApiSource(historical = false) {
  const workerSrc = historical ? fs.readFileSync(path.join(__dirname, 'fixtures/RetiredMilkTeaView.vue'), 'utf8') : fs.readFileSync(path.join(__dirname, '../src/core/worker.js'), 'utf8');
  const start = workerSrc.indexOf('const FRIEND_PANEL_ENTRY_METHODS = new Set([');
  assert.ok(start >= 0, 'FRIEND_PANEL_ENTRY_METHODS exists in worker.js');
  const end = workerSrc.indexOf('// ==================== 每日礼包总览', start);
  assert.ok(end > start, 'handleApiCall end marker exists');
  return `${workerSrc.slice(start, end)}\n;({ handleApiCall, collectPetDiaryErrorMeta })`;
}

function createFakeProc() {
  const handlers = {};
  const sent = [];
  return {
    sent,
    on: (event, cb) => { handlers[event] = cb; },
    emitMessage: msg => handlers.message && handlers.message(msg),
    send: msg => sent.push(msg),
    kill: () => {},
    exitCode: null,
    signalCode: null,
  };
}

function buildManagerHarness() {
  const proc = createFakeProc();
  const workers = {};
  const globalLogs = [];
  const manager = createWorkerManager({
    fork: () => proc,
    WorkerThread: undefined,
    runtimeMode: 'fork',
    processRef: { pkg: false, env: {} },
    mainEntryPath: '',
    workerScriptPath: '',
    workers,
    globalLogs,
    log: () => {},
    addAccountLog: () => {},
    normalizeStatusForPanel: data => data,
    buildConfigSnapshotForAccount: () => ({}),
    getOfflineAutoDeleteMs: () => Infinity,
    triggerOfflineReminder: () => {},
    addOrUpdateAccount: () => {},
    getAccounts: () => ({ accounts: [{ id: 'acct-1', name: 'A', code: 'x', platform: 'qq' }] }),
    deleteAccount: () => {},
  });
  assert.equal(manager.startWorker({ id: 'acct-1', name: 'A', code: 'x', platform: 'qq' }), true);
  const cleanup = () => createScheduler('worker_manager').clearAll();
  return { manager, proc, workers, cleanup };
}

test('legacy Worker relogin reads fresh local socket state without network calls or refresh while online/unknown', async () => {
  const h = buildManagerHarness(); const responses = []; let refreshes = 0; let localReads = 0;
  const sandbox = { isRunning: true, loginReady: true, socket: { readyState: 1 }, friendSyncPaused: false,
    getWs: () => { localReads++; return sandbox.socket; }, sendToMaster: message => responses.push(message), log() {},
    require: name => { throw new Error(`Unexpected dependency in local connection read: ${name}`); } };
  const entry = new vm.Script(extractWorkerApiSource()).runInContext(vm.createContext(sandbox));
  h.proc.send = message => { if (message.type === 'api_call') Promise.resolve().then(async () => {
    await entry.handleApiCall(message); h.proc.emitMessage(responses.at(-1));
  }); };
  const provider = createDataProvider({ workers: h.workers, getAccounts: () => ({ accounts: [{ id: 'acct-1', platform: 'wx' }] }),
    callWorkerApi: h.manager.callWorkerApi, tryAdoptAccountSession: h.manager.tryAdoptAccountSession,
    refreshAccountCode: async () => { refreshes++; return true; } });
  const routes = new Map();
  require('../src/controllers/admin-account-runtime-routes').registerAdminAccountRuntimeRoutes({
    app: { post: (url, fn) => routes.set(url, fn) }, provider, resolveAccountReference: id => id, canAccessAccount: () => true });
  const invoke = async () => {
    const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    await routes.get('/api/accounts/:id/relogin')({ params: { id: 'acct-1' } }, response); return response;
  };
  try {
    const online = await invoke(); assert.equal(online.body.mode, 'existing_connection'); assert.equal(refreshes, 0);
    for (const [socket, running, ready] of [[{ readyState: 1 }, true, false], [{ readyState: 0 }, true, false],
      [{ readyState: 2 }, true, false], [null, true, false]]) {
      sandbox.socket = socket; sandbox.isRunning = running; sandbox.loginReady = ready;
      const pending = await invoke(); assert.equal(pending.statusCode, 409); assert.equal(pending.body.needScan, false); assert.equal(refreshes, 0);
    }
    for (const [socket, running, ready] of [[{ readyState: 3 }, true, false], [null, false, false]]) {
      sandbox.socket = socket; sandbox.isRunning = running; sandbox.loginReady = ready;
      const before = refreshes; assert.equal((await invoke()).body.ok, true); assert.equal(refreshes, before + 1);
    }
    assert.equal(localReads, 7);
  } finally { h.cleanup(); }
});

test('元数据两种传输形态保留；畸形/超长/非标量不当业务拒绝；额外属性不透传', { timeout: 5000 }, async () => {
  const { manager, proc, cleanup } = buildManagerHarness();
  try {
    const cases = [
      {
        name: 'JSON 往返保留',
        meta: JSON.parse(JSON.stringify({ business: true, code: 'PET_DIARY_LIMIT' })),
        expectBusiness: true,
        expectCode: 'PET_DIARY_LIMIT',
      },
      {
        name: 'structuredClone 保留',
        meta: structuredClone({ business: true, code: 'PET_DIARY_ALREADY' }),
        expectBusiness: true,
        expectCode: 'PET_DIARY_ALREADY',
      },
      {
        name: '旧式仅 error 字符串',
        meta: undefined,
        expectBusiness: false,
      },
      {
        name: '缺失 business',
        meta: { code: 'PET_DIARY_LIMIT' },
        expectBusiness: false,
      },
      {
        name: 'business 非严格布尔',
        meta: { business: 'true', code: 'PET_DIARY_LIMIT' },
        expectBusiness: false,
      },
      {
        name: 'code 非字符串',
        meta: { business: true, code: 42 },
        expectBusiness: false,
      },
      {
        name: 'code 超长',
        meta: { business: true, code: `PET_DIARY_${'A'.repeat(200)}` },
        expectBusiness: false,
      },
      {
        name: 'code 前缀不符',
        meta: { business: true, code: 'SOMETHING_ELSE' },
        expectBusiness: false,
      },
      {
        name: '数组形态',
        meta: [{ business: true, code: 'PET_DIARY_LIMIT' }],
        expectBusiness: false,
      },
      {
        name: '额外属性不透传',
        meta: {
          business: true, code: 'PET_DIARY_LIMIT',
          stack: 'SECRET_STACK', cause: { secret: true }, extra: ['x'],
        },
        expectBusiness: true,
        expectCode: 'PET_DIARY_LIMIT',
      },
    ];
    for (const c of cases) {
      const promise = manager.callWorkerApi('acct-1', 'operatePetDiary', 'feed', {});
      const call = proc.sent.find(m => m.type === 'api_call');
      assert.ok(call, `api_call dispatched (${c.name})`);
      proc.sent.length = 0;
      proc.emitMessage({
        type: 'api_response', id: call.id, result: null,
        error: '业务拒绝', errorMeta: c.meta,
      });
      const err = await rejectionOf(promise);
      if (c.expectBusiness) {
        assert.equal(err.business, true, `business restored (${c.name})`);
        assert.equal(err.code, c.expectCode, `code restored (${c.name})`);
        assert.equal(err.stack.includes('SECRET_STACK'), false, `stack not passed through (${c.name})`);
        assert.equal('cause' in err, false, `cause not passed through (${c.name})`);
        assert.equal('extra' in err, false, `extra props not passed through (${c.name})`);
      } else {
        assert.notEqual(err.business, true, `not business (${c.name})`);
        assert.equal(err.code, undefined, `no code (${c.name})`);
      }
    }
  } finally {
    cleanup();
  }
});

// ==================== 5. 请求关联：并发、乱序、超时迟到、重复 ====================

test('并发/乱序/重复响应不串单；超时后迟到响应无副作用；成功响应原样返回', { timeout: 5000 }, async () => {
  const { manager, proc, cleanup } = buildManagerHarness();
  try {
    // 成功响应原样返回
    const ok = manager.callWorkerApi('acct-1', 'operatePetDiary', 'draw', {});
    const call1 = proc.sent.find(m => m.type === 'api_call');
    proc.sent.length = 0;
    proc.emitMessage({ type: 'api_response', id: call1.id, result: { action: 'draw', rewards: [1] } });
    assert.deepEqual(await ok, { action: 'draw', rewards: [1] });

    // 并发 + 乱序响应
    const pA = manager.callWorkerApi('acct-1', 'operatePetDiary', 'feed', {});
    const pB = manager.callWorkerApi('acct-1', 'operatePetDiary', 'seeds', {});
    const [callA, callB] = proc.sent.filter(m => m.type === 'api_call');
    proc.sent.length = 0;
    proc.emitMessage({ type: 'api_response', id: callB.id, result: { which: 'B' } });
    proc.emitMessage({ type: 'api_response', id: callA.id, result: { which: 'A' } });
    assert.deepEqual(await pB, { which: 'B' });
    assert.deepEqual(await pA, { which: 'A' });

    // 重复响应：第二次为 no-op，不重复完成、不抛错
    proc.emitMessage({ type: 'api_response', id: callA.id, result: { which: 'A-dup' } });
    proc.emitMessage({ type: 'api_response', id: callB.id, error: 'dup error' });

    // 超时后迟到响应
    const late = manager.callWorkerApi('acct-1', 'operatePetDiary', 'compensation', { _timeoutMs: 5 });
    const callLate = proc.sent.find(m => m.type === 'api_call');
    proc.sent.length = 0;
    await assert.rejects(late, /API Timeout/);
    await new Promise(resolve => setTimeout(resolve, 20));
    proc.emitMessage({ type: 'api_response', id: callLate.id, result: { late: true } });
    proc.emitMessage({ type: 'api_response', id: callLate.id, error: 'late error' });

    // 完成请求不遗留计时器
    const snapshot = getSchedulerRegistrySnapshot('worker_manager');
    const leftover = snapshot.schedulers[0].tasks
      .map(t => t.name).filter(name => name.startsWith('api_timeout_'));
    assert.deepEqual(leftover, []);
  } finally {
    cleanup();
  }
});

// ==================== 6. 旧式 error 字符串响应仍正常拒绝 ====================

test('旧式仅含 error 字符串的响应仍正常拒绝为普通 Error', { timeout: 5000 }, async () => {
  const { manager, proc, cleanup } = buildManagerHarness();
  try {
    const promise = manager.callWorkerApi('acct-1', 'operatePetDiary', 'story', { order: 1 });
    const call = proc.sent.find(m => m.type === 'api_call');
    proc.emitMessage({
      type: 'api_response', id: call.id, result: null, error: '账号未就绪（未登录或连接未打开），请稍后重试',
    });
    const err = await rejectionOf(promise);
    assert.match(err.message, /账号未就绪/);
    assert.notEqual(err.business, true);
    assert.equal(err.code, undefined);
  } finally {
    cleanup();
  }
});

// ==================== 7. 成功操作使读写路由共享的真实缓存失效 ====================


// 服务→真实Worker入口→真实消息序列化→管理器→provider→真实路由。
let milkWireCase = 0;
for (const wire of [value => JSON.parse(JSON.stringify(value)), value => structuredClone(value)]) {
  test('奶茶固定业务码跨完整消息链保持；普通读取错误无码；成功与结果未知失效缓存', async () => {
    const previousAccount = process.env.FARM_ACCOUNT_ID;
    process.env.FARM_ACCOUNT_ID = `synthetic-milk-wire-${++milkWireCase}`;
    await loadProto();
    const ws = { readyState: 1 }; const calls = []; let mode = 'ok'; let serverVersion = 0;
    const files = ['../src/utils/network','../src/services/activity','./fixtures/milk-tea-service'].map(require.resolve);
    const previous = files.map(file => [file, require.cache[file]]);
    const network = { getWs: () => ws, isConnected: () => true, sendMsgAsync: async (_service, method, payload) => {
      calls.push(method);
      if (mode === 'listError' && method === 'List') throw new Error('list failed');
      if (mode === 'groupError' && method === 'GetGroup') throw new Error('group failed');
      if (method === 'List') return { body: types.ActivityListReply.encode(types.ActivityListReply.create({ groups: [{ activity: { id: 2026110100, start_time: 1, end_time: 4102444800 } }] })).finish() };
      if (method === 'GetGroup') return { body: types.MilkTeaGetGroupReply.encode(types.MilkTeaGetGroupReply.create({ group: { head: { activity_id: 2026110100, begin_time: 1, end_time: 4102444800 }, children: [{ head: { activity_id: 2026110101 }, milk_tea: { summary: { shop_name: `版本${serverVersion}`, level: 1 } } }] } })).finish() };
      if (method === 'Bag') return { body: types.BagReply.encode(types.BagReply.create({ item_bag: { items: [{id:1041,count:500},{id:1042,count:10}] } })).finish() };
      if (mode === 'writeError') throw new Error('write failed');
      const req = types.MilkTeaOperateRequest.decode(payload); serverVersion++;
      return { body: types.MilkTeaOperateReply.encode(types.MilkTeaOperateReply.create({ activity_id: req.activity_id, operate_type: req.operate_type, milk_tea_boost: { cups: 40 } })).finish() };
    } };
    require.cache[files[0]] = { id:files[0],filename:files[0],loaded:true,exports:network };
    delete require.cache[files[1]]; delete require.cache[files[2]];
    const service = require('./fixtures/milk-tea-service');
    const { manager, proc, cleanup } = buildManagerHarness();
    let ready = true;
    const responses = [];
    const sandbox = { isRunning: true, loginReady: true, friendSyncPaused: false, getWs: () => ws, isConnected: () => ready, sendToMaster: message => responses.push(message), log: () => {}, require: request => {
      if (request === '../services/milk-tea-activity') return withFixedMilkTeaClock(service);
      if (request === '../services/warehouse') return { getBag: async () => ({ items: [{ id: 1042, count: 10 }] }), getBagItems: bag => bag.items };
      if (request === '../services/operation-error-meta') return require('../src/services/operation-error-meta');
      throw new Error(`unexpected worker dependency: ${request}`);
    } };
    const entry = new vm.Script(extractWorkerApiSource(true)).runInContext(vm.createContext(sandbox));
    proc.send = msg => { proc.sent.push(msg); if(msg.type === 'api_call') Promise.resolve().then(async()=>{ await entry.handleApiCall(wire(msg)); proc.emitMessage(wire(responses.at(-1))); }); };
    const provider = createDataProvider({ getAccounts:()=>({accounts:[{id:'acct-1'}]}), callWorkerApi:manager.callWorkerApi });
    // Explicit retired provider forwarding, absent from current production.
    Object.assign(provider, { getMilkTeaActivity: ref => manager.callWorkerApi(ref, 'getMilkTeaActivity'),
      queryMilkTeaActivity: (ref, kind, params) => manager.callWorkerApi(ref, 'queryMilkTeaActivity', kind, params),
      operateMilkTea: (ref, action, input) => manager.callWorkerApi(ref, 'operateMilkTea', action, input) });
    provider.getStatus = () => ({ connection: { connected: true } }); provider.isAccountRunning = async()=>true;
    const routes = new Map(); const reader = createActivityReadCache();
    registerAdminMilkTeaActivityRoutes({ app: { get:(url,fn)=>routes.set(url,fn), post:(url,fn)=>routes.set(url,fn) }, provider, activityReader:reader, getAccountIdFromRequest:()=> 'acct-1', canAccessAccount:()=>true, sendProviderError:(res,err)=>res.status(502).json({ok:false,error:err.message}) });
    async function invoke(url, body) { let status=200; let data; const res={status:value=>{status=value;return res;},json:value=>{data=value;}}; await routes.get(url)({body},res); return {status,data}; }
    const operate = input => invoke('/api/activity/milk-tea/operate',{action:'boost',input});
    try {
      assert.equal(provider.operatePetDiary,undefined); assert.equal(provider.getBearActivity,undefined); assert.equal(provider.operateSeasonWish,undefined);
      let response = await operate({count:0}); assert.equal(response.status,400); assert.equal(response.data.code,'SEASON_WISH_MILK_TEA_INVALID_INPUT'); assert.deepEqual(calls,['List','GetGroup']);
      for(const failMode of ['listError','groupError']) {
        calls.length=0;mode=failMode;response=await operate({count:1,confirmedCosts:[{itemId:1042,count:'1'}]});
        assert.equal(response.status,502);assert.equal(response.data.code,undefined);assert.deepEqual(calls,failMode==='listError'?['List']:['List','GetGroup']);
      }
      calls.length=0;mode='ok';ready=false;ws.readyState=0; response=await operate({count:1});assert.equal(response.status,400);assert.equal(response.data.code,'SEASON_WISH_MILK_TEA_NOT_READY');assert.equal(calls.length,0);ready=true;ws.readyState=1;
      mode='ok';const snapshot=await invoke('/api/activity/milk-tea');assert.equal(snapshot.data.ok,true);assert.equal((await invoke('/api/activity/milk-tea')).data.upstreamCached,true);
      response=await operate({count:1,confirmedCosts:[{itemId:1042,count:'1'}]});assert.equal(response.data.ok,true);
      assert.equal((await invoke('/api/activity/milk-tea')).data.upstreamCached,false);
      mode='writeError';calls.length=0;response=await operate({count:1,confirmedCosts:[{itemId:1042,count:'1'}]});assert.equal(response.data.outcome,'unknown');assert.equal(calls.filter(m=>m==='Operate').length,1);
      mode='ok';assert.equal((await invoke('/api/activity/milk-tea')).data.upstreamCached,false);
      calls.length=0;await assert.rejects(provider.queryMilkTeaActivity('acct-1','rank',{page:0}),err=>err.code==='SEASON_WISH_MILK_TEA_INVALID_INPUT');
      assert.deepEqual(calls,['List','GetGroup']);
    } finally {
      cleanup(); for(const [file,entry] of previous) { if(entry)require.cache[file]=entry;else delete require.cache[file]; }
      if (previousAccount === undefined) delete process.env.FARM_ACCOUNT_ID; else process.env.FARM_ACCOUNT_ID = previousAccount;
    }
  });
}

for (const wire of [value => JSON.parse(JSON.stringify(value)), value => structuredClone(value)]) {
  test('travel panel and free actions cross the Worker boundary with scoped reads, immutable targets and one receipt', async t => {
    const { rpc, type } = require('../src/services/shop-travel-rpc');
    const { createPetTravel } = require('../src/services/pet-travel');
    const { createShopTravelActions } = require('../src/services/shop-travel-actions');
    const { registerAdminGameUpdateRoutes } = require('../src/controllers/admin-game-update-routes');
    const { manager, proc, workers, cleanup } = buildManagerHarness();
    t.after(cleanup);
    const prefix = path.resolve(dataDir, 'travel-');
    assert.ok(prefix.startsWith(dataDir + path.sep));
    const dir = fs.mkdtempSync(prefix);
    const now = 1797057000;
    let clock = now * 1000;
    const nowMs = () => clock;
    const season = 2026122501;
    const gift = { id: 1002, count: 10 };
    const calls = [];
    const log = require('../src/utils/utils');
    const logger = log.log;
    const credits = [];
    log.log = (_label, _message, meta) => { if (meta?.event === 'activity_confirmed') credits.push(meta.action); };
    t.after(() => { log.log = logger; });
    const offers = { groups: [{ info: { id: 2026122500 }, children: [
      { info: { id: season, group: 2026122500, status: 1, starts: now - 800, ends: now + 86400 },
        pass: { kind: 2, level: 1, tiers: [{ id: 1, state: 2, free: [gift] }] } },
    ] }] };
    const fixture = {
      GetTravelInfo: ['TravelReply', { data: { trip: { owned: [{ dog: 90002 }] }, inventory: [{ id: 8010011, count: 1 }] } }],
      GetDogInfo: ['Guard', { current: 0 }], GetMap: ['TravelMap', {}],
      GetDiaries: ['Diaries', {}], GetCardBook: ['AlbumSnapshot', {}], List: ['SeasonList', offers],
      Operate: ['PassReceipt', { id: season, command: 76, rewards: { ids: [1], items: [gift] } }],
    };
    const commands = [];
    let diaryError;
    async function offline(_service, method, bytes) {
      calls.push(method);
      if (method === 'GetDiaries' && diaryError) throw diaryError;
      if (method === 'Operate') {
        const codec = type('FreeClaim');
        commands.push(codec.toObject(codec.decode(bytes), { longs: Number }));
      }
      const [name, values] = fixture[method];
      const codec = type(name);
      return { body: codec.encode(codec.fromObject(values)).finish() };
    }
    const socket = { readyState: 1 };
    const ownership = () => ({ account: 'fixture', key: 'session', connection: socket, valid: () => socket.readyState === 1 });
    const travel = createPetTravel({ now: nowMs, dir, ownership,
      rpc: (method, input) => rpc(method, input, offline), gold: () => ({ known: true, amount: '0' }) });
    const warnings = [];
    const actions = createShopTravelActions({ tick: async () => null }, travel,
      (_label, message) => warnings.push(message), nowMs, ownership);
    let wakeups = 0;
    let lastWorkerResponse;
    const sandbox = {
      isRunning: true, loginReady: true, friendSyncPaused: false, getWs: () => socket,
      unifiedSchedulerRunning: true, unifiedTickActive: false, scheduleUnifiedNextTick: () => { wakeups++; },
      sendToMaster(response) {
        lastWorkerResponse = wire(response);
        proc.emitMessage(lastWorkerResponse);
      },
      log() {},
      require: spec => {
        if (spec === '../services/shop-travel-actions') return actions;
        if (spec === '../services/operation-error-meta') return require('../src/services/operation-error-meta');
        throw new Error('unexpected dependency');
      },
    };
    const worker = new vm.Script(extractWorkerApiSource()).runInContext(vm.createContext(sandbox));
    proc.send = message => {
      if (message.type === 'api_call') queueMicrotask(() => worker.handleApiCall(wire(message)));
    };
    workers['acct-1'].status = { connection: { connected: true } };
    const provider = createDataProvider({ workers, getAccounts: () => ({ accounts: [{ id: 'acct-1' }] }), callWorkerApi: manager.callWorkerApi });
    provider.getStatus = () => ({ connection: { connected: true } });
    const routes = new Map();
    const register = (url, handler) => routes.set(url, handler);
    let allowed = true;
    registerAdminGameUpdateRoutes({ app: { get: register, post: register }, provider,
      getAccountIdFromRequest: () => 'acct-1', canAccessAccount: () => allowed,
      sendProviderError: (res, err) => res.json({ ok: false, error: err.message }) });
    let status;
    async function request(suffix = '', body, query) {
      status = 200;
      let payload;
      const res = { status: value => { status = value; return res; }, json: value => { payload = value; } };
      await routes.get(`/api/activity/pet-travel${suffix}`)({ body, query }, res);
      return payload;
    }

    const busy = await require('../src/services/commerce-ledger').exclusive(() => request('/diaries'));
    assert.equal(status, 409);
    assert.equal(busy.code, 'COMMERCE_BUSY');
    assert.equal(busy.ok, false);
    assert.equal(calls.length, 0);
    assert.equal((await request('/diaries', null, { cursor: 'bad' })).code, 'TRAVEL_CURSOR');
    assert.equal(status, 400);
    assert.equal(calls.length, 0);

    const journal = path.join(dir, 'game-actions', 'fixture.travel.json');
    fs.mkdirSync(path.dirname(journal));
    const oldRecord = { version: 1, owner: 'fixture', revision: 4, seq: 0,
      policy: { smart: false, dailyGold: 900, autoClaim: false, autoDepart: false, dogId: 0, foodId: 0, toyId: 0, count: 1 },
      day: require('../src/services/pet-travel-access').day(now * 1000), spent: 45, holds: {}, blocked: {},
      progress: { checked: {} }, seenLetters: [], finished: { album: [], pass: [] },
      replenishment: { automatic: true, food: 8010011, before: 1, count: 3, at: now - 5 } };
    const version = require('../package.json').version;
    const brokenJson = '{"fixture-private":';
    fs.writeFileSync(journal, brokenJson);
    const lstat = fs.lstatSync;
    const denyJournalPath = t.mock.method(fs, 'lstatSync', (target, ...options) => {
      if (target === journal) throw Object.assign(new Error(`synthetic file permission error: ${journal}`), { code: 'EACCES' });
      return lstat(target, ...options);
    });
    try {
      assert.equal((await request()).code, 'FEATURE_JOURNAL_UNREADABLE');
      assert.equal(status, 503);
      assert.equal(lastWorkerResponse.error, '本地操作记录不可读，已暂停提交');
      assert.deepEqual(lastWorkerResponse.errorMeta, { travelCode: 'FEATURE_JOURNAL_UNREADABLE' });
    } finally {
      denyJournalPath.mock.restore();
    }
    clock += 2100;
    await actions.tick(() => true);
    assert.deepEqual(warnings, ['宠物游历检查暂缓，请检查连接和操作记录']);
    assert.equal(fs.readFileSync(journal, 'utf8'), brokenJson);
    assert.deepEqual(calls, []);
    for (const [source, code, reason, section] of [
      [brokenJson, 'FEATURE_JOURNAL_UNREADABLE', '无法读取'],
      [JSON.stringify({ ...oldRecord, owner: 'other-private' }), 'FEATURE_JOURNAL_INVALID', '格式校验失败', 'OWNER'],
      [JSON.stringify({ ...oldRecord, version: 999 }), 'FEATURE_JOURNAL_INVALID', '格式校验失败', 'FORMAT'],
      [JSON.stringify({ ...oldRecord, holds: [] }), 'FEATURE_JOURNAL_INVALID', '格式校验失败', 'ORDERS'],
    ]) {
      const bytes = Buffer.from(source);
      fs.writeFileSync(journal, bytes);
      for (const result of [
        () => request('/action', { action: 'pass', stamp: 'old' }),
        () => request('/policy', { revision: 'old', policy: oldRecord.policy }),
        () => request(),
        () => request('/diaries'),
      ]) {
        assert.deepEqual(await result(), {
          ok: false, code, error: require('../src/services/operation-error-meta')
            .travelPanelError(section ? code + '/' + section : code).message,
        });
        assert.equal(status, 503);
        const detail = require('../src/services/operation-error-meta').travelPanelError(lastWorkerResponse.errorMeta.travelCode);
        assert.ok(detail.message.includes(reason));
        assert.ok(detail.message.includes(version));
        assert.ok(detail.message.includes(section ? code + '/' + section : code));
        assert.doesNotMatch(detail.message, /other-private|fixture|\.json/);
      }
      assert.throws(() => travel.tick(() => true), { code });
      assert.deepEqual(fs.readFileSync(journal), bytes);
      assert.deepEqual(calls, []);
    }
    allowed = false;
    assert.deepEqual(await request(), { ok: false, error: '无权访问此账号' });
    assert.equal(status, 403);
    allowed = true;
    // Recover the same fixture without advancing the clock to the read cooldown.
    fs.writeFileSync(journal, JSON.stringify(oldRecord));
    const initial = await request();
    assert.equal(initial.ok, true, initial.error);
    assert.equal(initial.data.policy.dailyGold, 900);
    assert.equal(initial.data.spent, 45);
    assert.equal(initial.data.travel.awaitingSupply, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(journal, 'utf8')).replenishment, oldRecord.replenishment);
    assert.equal(initial.data.travel.progress.passReady, 1);
    assert.equal((await request()).data.travel.stamp, initial.data.travel.stamp);
    assert.deepEqual((await request('/diaries')).data.entries, []);
    assert.deepEqual((await request('/diaries')).data.entries, []);
    assert.equal(calls.filter(k => k === 'GetTravelInfo').length, 1);
    assert.equal(calls.filter(k => k === 'GetDiaries').length, 1);
    const policy = { ...initial.data.policy, autoRewards: true };
    const saved = await request('/policy', { revision: initial.data.revision, policy });
    assert.deepEqual(saved.data.policy, policy);
    const old = { action: 'pass', stamp: initial.data.travel.stamp };
    assert.equal((await request('/action', old)).code, 'TRAVEL_STALE');
    assert.equal(status, 409);
    assert.equal(commands.length, 0);
    const current = { ...old, stamp: (await request()).data.travel.stamp };
    assert.equal((await request('/action', { ...current, command: 1 })).ok, false);
    const done = await request('/action', current);
    assert.equal(done.ok, true, done.error);
    assert.equal(done.data.pending, false);
    assert.equal(done.data.travel.progress.passReady, 0);
    assert.equal((await request('/action', current)).ok, false);
    assert.equal((await request()).data.travel.progress.passReady, 0);
    assert.equal(wakeups, 2);
    assert.deepEqual(commands, [{ id: season, command: 76 }]);
    assert.deepEqual(credits, ['travel_pass']);
    diaryError = Object.assign(new Error('private upstream diagnostic'), { isGovernedRejection: true, governedReason: 'budget_method' });
    const limited = await request('/diaries', null, { cursor: '123' });
    assert.equal(status, 429);
    assert.equal(limited.code, 'TRAVEL_READ_LIMIT');
    assert.doesNotMatch(limited.error, /private/);
    const attempts = calls.length;
    diaryError = null;
    assert.equal((await request('/diaries', null, { cursor: '123' })).code, 'TRAVEL_READ_LIMIT');
    assert.equal(calls.length, attempts);
    clock += 15_001;
    assert.equal((await request('/diaries', null, { cursor: '123' })).ok, true);
    assert.equal(calls.length, attempts + 1);
    diaryError = Object.assign(new Error('private upstream diagnostic'), { isGovernedRejection: true, governedReason: 'budget_method' });
    diaryError.unknown = true;
    assert.equal((await request('/diaries', null, { cursor: '124' })).code, undefined);
    assert.equal(commands.length, 1);

    // A readable ledger with an unresolved purchase of unknown shape still
    // fences buying. Reading an independent diary does not need that order.
    diaryError = null;
    const prior = JSON.parse(fs.readFileSync(journal, 'utf8'));
    fs.writeFileSync(journal, JSON.stringify({ ...prior, replenishment: [] }));
    clock += 15_001;
    const heldPurchase = await request();
    assert.equal(heldPurchase.data.travel.awaitingSupply, true);
    assert.equal(heldPurchase.data.travel.canBuy, false);
    assert.equal((await request('/action', { action: 'buy', stamp: heldPurchase.data.travel.supplyStamp,
      foodId: 8010011, count: 1, cost: 10000 })).ok, false);
    assert.equal((await request('/diaries', null, { cursor: '125' })).ok, true);
    assert.equal(calls.filter(method => method === 'BuyGoods').length, 0);
    const after = JSON.parse(fs.readFileSync(journal, 'utf8'));
    assert.deepEqual(after.replenishment, []);
    assert.equal(after.spent, prior.spent);
    assert.deepEqual(after.policy, prior.policy);
    socket.readyState = 3;
    assert.equal((await request()).ok, false);
  });
}
