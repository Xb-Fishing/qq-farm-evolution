const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

// 神秘商人面板读取缓存（2026-10-03 防封巡检收口）：面板横幅 3 小时固定
// 刷新、商城页挂载与账号切换此前每次都直发 MysteryShopService.GetActiveNPC。
// 现在 Worker 的 getMysteryShop case 走 60s 成功缓存 + 在途合并 + 失败 60s
// 冷却，Buy/Abandon 成功后在服务内部失效（手动购买与自动购买共用写函数）；
// 自动购买 checkAndAutoBuyMysteryShop 仍保持无缓存新鲜读取。
// 真实调用链 = 真实神秘商人路由 → 真实 Worker 管理器（fork 消息通道）→
// 从 worker.js 提取的真实 handleApiCall（vm 沙箱）→ 真实商人服务，
// 仅在上游传输边界（sendMsgAsync）注入可控模拟。

// 独立数据目录：在任何业务模块加载前设置（skill 隔离硬规则）
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mystery-panel-cache-'));
process.env.FARM_DATA_DIR = DATA_DIR;

const { createScheduler } = require('../src/services/scheduler');
const { createWorkerManager } = require('../src/runtime/worker-manager');
const { createDataProvider } = require('../src/runtime/data-provider');
const { registerAdminMysteryShopRoutes } = require('../src/controllers/admin-mystery-shop-routes');

const workerSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'worker.js'), 'utf8');

/**
 * 最小可控时钟：商人服务与面板缓存只依赖 Date.now()，直接补丁比
 * node:test MockTimers 更窄（不触碰真实定时器，避免挂起管理器链的
 * api_timeout / watchdog 定时任务）。
 */
function fakeClock(start = Date.now()) {
  const realNow = Date.now;
  let now = start;
  Date.now = () => now;
  return {
    advance(ms) { now += ms; },
    restore() { Date.now = realNow; },
  };
}

// 合成身份：npc/item 均为测试专用 ID，不使用本机真实账号数据
const NPC_ID = 710001;
const ITEM_ID = 60001;

function confirmedQuote() {
  return { npcId: NPC_ID, itemId: ITEM_ID, itemType: 1, itemCount: 2,
    currencyId: 1001, price: 500, originalPrice: 1000, discount: 50, startTime: 1000, endTime: 0 };
}

function confirmation() {
  return { accountId: 'acct-1', ...confirmedQuote() };
}

function activeOffer() {
  return {
    active: true,
    npc: {
      npc_id: NPC_ID, item_id: ITEM_ID, item_type: 1, item_count: 2,
      currency_id: 1001, price: 500, original_price: 1000, discount: 50,
      purchased: false,
    },
    start_time: 1000, end_time: 0,
  };
}

function emptyReply() {
  return { active: false, npc: {}, start_time: 0, end_time: 0 };
}

function buyReply() {
  return { reward: { item_id: ITEM_ID, count: 2 }, npc: { purchased: true } };
}

function mockModule(filename, exports) {
  return { id: filename, filename, loaded: true, exports, paths: [] };
}

function makeType() {
  return {
    create: value => value,
    encode: () => ({ finish: () => Buffer.alloc(0) }),
    decode: body => body,
  };
}

/**
 * 加载真实商人服务，仅在上游边界注入可控模拟。
 * transport.calls 记录全部上游方法；transport.routes 可按方法覆盖；
 * transport.server 模拟服务端状态（Buy/Abandon 成功后报价清空）。
 * automation 经 mock store 按测试改写。
 */
let nextGid = 0;
function loadMysteryFixture(gid = ++nextGid) {
  const servicePath = require.resolve('../src/services/mystery-shop');
  const gameConfigPath = require.resolve('../src/config/gameConfig');
  const storePath = require.resolve('../src/models/store');
  const networkPath = require.resolve('../src/utils/network');
  const protoPath = require.resolve('../src/utils/proto');
  const utilsPath = require.resolve('../src/utils/utils');
  const paths = [servicePath, gameConfigPath, storePath, networkPath,
    protoPath, utilsPath];
  const previous = new Map(paths.map(file => [file, require.cache[file]]));

  const transport = {
    calls: [],
    server: { offer: activeOffer(), automation: {}, socket: {} },
    routes: {},
  };
  transport.routes.GetActiveNPC = () => ({ body: transport.server.offer });
  transport.routes.Buy = () => {
    transport.server.offer = emptyReply();
    return { body: buyReply() };
  };
  transport.routes.Abandon = () => {
    transport.server.offer = emptyReply();
    return { body: {} };
  };

  require.cache[gameConfigPath] = mockModule(gameConfigPath, {
    getItemById: () => null,
    getItemImageById: () => '',
  });
  require.cache[storePath] = mockModule(storePath, {
    getAutomation: () => transport.server.automation,
  });
  require.cache[networkPath] = mockModule(networkPath, {
    getWs: () => transport.server.socket,
    isConnected: () => !!transport.server.socket,
    getUserState: () => ({ gid }),
    sendMsgAsync: async (service, method) => {
      transport.calls.push(method);
      const route = transport.routes[method];
      if (!route) throw new Error(`unexpected rpc ${method}`);
      return route();
    },
  });
  const replyType = makeType();
  replyType.decode = body => {
    if (body && body.__failDecode) throw new Error('mystery reply decode failed');
    return body;
  };
  require.cache[protoPath] = mockModule(protoPath, {
    types: {
      GetActiveMysteryNPCRequest: makeType(),
      GetActiveMysteryNPCReply: replyType,
      BuyMysteryShopRequest: makeType(),
      BuyMysteryShopReply: makeType(),
      AbandonMysteryShopRequest: makeType(),
      AbandonMysteryShopReply: makeType(),
    },
  });
  require.cache[utilsPath] = mockModule(utilsPath, {
    toNum: value => Number(value) || 0,
    log: () => {},
    logWarn: () => {},
  });
  delete require.cache[servicePath];

  return {
    service: require(servicePath),
    transport,
    setAutomation(value) { transport.server.automation = value; },
    restore() {
      for (const file of paths) {
        if (previous.get(file)) require.cache[file] = previous.get(file);
        else delete require.cache[file];
      }
    },
  };
}

/** 从 worker.js 提取真实管理入口（与 worker-api-error 测试同一切片边界）。 */
function extractWorkerApiSource() {
  const start = workerSrc.indexOf('const FRIEND_PANEL_ENTRY_METHODS = new Set([');
  assert.ok(start >= 0, 'FRIEND_PANEL_ENTRY_METHODS exists in worker.js');
  const end = workerSrc.indexOf('// ==================== 每日礼包总览', start);
  assert.ok(end > start, 'handleApiCall end marker exists');
  return `${workerSrc.slice(start, end)}\n;({ handleApiCall })`;
}

function buildWorkerEntry(service) {
  const responses = [];
  const listeners = new Set();
  const sandbox = {
    isRunning: true,
    loginReady: true,
    getWs: () => ({ readyState: 1 }),
    sendToMaster: message => {
      responses.push(message);
      // 并发 handleApiCall 的响应可能交错，按请求 ID 配对分发
      for (const fn of listeners) fn(message);
    },
    log: () => {},
    friendSyncPaused: false,
    require: request => {
      if (request === '../services/mystery-shop') return service;
      throw new Error(`unexpected require from handleApiCall: ${request}`);
    },
  };
  const script = new vm.Script(extractWorkerApiSource(), { filename: 'worker.js#api-entry' });
  const { handleApiCall } = script.runInContext(vm.createContext(sandbox));
  return {
    handleApiCall,
    responses,
    addListener: fn => listeners.add(fn),
    removeListener: fn => listeners.delete(fn),
  };
}

/** 假 Worker 进程：send 记录消息，message 处理器由管理器注册。 */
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
  return { manager, proc, cleanup };
}

/** 组装完整真实链：商人服务 → Worker 入口 → 管理器 → 神秘商人路由。 */
function buildAdminChain({ service, connected = true } = {}) {
  const workerEntry = buildWorkerEntry(service);
  const { manager, proc, cleanup } = buildManagerHarness();

  proc.send = msg => {
    proc.sent.push(msg);
    if (msg.type === 'api_call') {
      Promise.resolve().then(async () => {
        // 每次 handleApiCall 恰好回一条同 ID 响应；按 ID 过滤避免并发交错串单
        let response = null;
        const onSend = message => {
          if (message && message.id === msg.id) response = message;
        };
        workerEntry.addListener(onSend);
        try {
          await workerEntry.handleApiCall(msg);
        } finally {
          workerEntry.removeListener(onSend);
        }
        if (response) proc.emitMessage(response);
      });
    }
  };

  const provider = {
    ...createDataProvider({ getAccounts: () => ({ accounts: [{ id: 'acct-1' }] }), callWorkerApi: manager.callWorkerApi }),
    getStatus: () => ({ connection: { connected } }),
    getGamePanelReadScope: () => 'acct-1:worker-1',
  };
  const routes = new Map();
  const app = {
    get: (url, handler) => routes.set(url, handler),
    post: (url, handler) => routes.set(url, handler),
  };
  registerAdminMysteryShopRoutes({
    app,
    provider,
    getAccountIdFromRequest: () => 'acct-1',
    canAccessAccount: () => true,
    sendProviderError: (_res, err) => { throw err; },
  });

  async function invoke(url, body = {}) {
    let status = 200;
    let payload;
    const res = {
      status(code) { status = code; return res; },
      json(data) { payload = data; },
    };
    await routes.get(url)({ body }, res);
    return { status, payload };
  }

  const readMystery = () => invoke('/api/shop/mystery');
  const buyMystery = () => invoke('/api/shop/mystery/buy', confirmation());
  const abandonMystery = () => invoke('/api/shop/mystery/abandon', confirmation());

  return { manager, proc, cleanup, invoke, readMystery, buyMystery, abandonMystery };
}

const readCount = transport => transport.calls.filter(c => c === 'GetActiveNPC').length;
const buyCount = transport => transport.calls.filter(c => c === 'Buy').length;
const abandonCount = transport => transport.calls.filter(c => c === 'Abandon').length;

test('神秘商人拒绝旧版写入和错误账号，缺价或失效报价不派发 Worker', async () => {
  const fixture = loadMysteryFixture();
  const chain = buildAdminChain({ service: fixture.service });
  try {
    for (const operation of ['buy', 'abandon']) {
      for (const input of [{}, { npcId: NPC_ID }, { ...confirmation(), accountId: 'acct-2' },
        { ...confirmation(), price: undefined }, { ...confirmation(), price: '500' },
        { ...confirmation(), price: Number.MAX_SAFE_INTEGER + 1 }, { ...confirmation(), endTime: 1 }]) {
        const rejected = await chain.invoke(`/api/shop/mystery/${operation}`, input);
        assert.equal(rejected.status, 400);
        assert.match(rejected.payload.error, /刷新页面并重新确认/);
      }
    }
    assert.ok(!chain.proc.sent.some(msg => msg.type === 'api_call'));
    assert.deepEqual(fixture.transport.calls, []);
  } finally {
    chain.cleanup();
    fixture.restore();
  }
});

test('购买和请离都越过旧面板缓存核价，变价、换商人或过期时不发送写入', async () => {
  const fixture = loadMysteryFixture();
  const chain = buildAdminChain({ service: fixture.service });
  try {
    for (const operation of [chain.buyMystery, chain.abandonMystery]) {
      for (const change of [{ npc_id: NPC_ID + 1 }, { price: 501 }, { currency_id: 1002 },
        { item_id: ITEM_ID + 1 }, { item_count: 3 }, { purchased: true }, { end_time: 1 }, { active: false }]) {
        fixture.transport.server.offer = activeOffer();
        const warm = await chain.readMystery();
        assert.equal(warm.payload.data.price, 500);
        const fresh = activeOffer();
        Object.assign('end_time' in change || 'active' in change ? fresh : fresh.npc, change);
        fixture.transport.server.offer = fresh;
        const before = readCount(fixture.transport);
        await assert.rejects(operation(), /报价已变化/);
        assert.equal(readCount(fixture.transport), before + 1);
      }
    }
    assert.equal(buyCount(fixture.transport), 0);
    assert.equal(abandonCount(fixture.transport), 0);
  } finally {
    chain.cleanup();
    fixture.restore();
  }
});

test('核价时重连、并发提交和自动检查均不能额外派发购买', async () => {
  const fixture = loadMysteryFixture();
  const chain = buildAdminChain({ service: fixture.service });
  try {
    fixture.setAutomation({ mystery_shop_auto_buy: true, mystery_shop_allow_gold: true });
    let release;
    const reading = new Promise(resolve => {
      fixture.transport.routes.GetActiveNPC = () => new Promise(done => {
        release = () => done({ body: activeOffer() });
        resolve();
      });
    });
    const pending = chain.buyMystery();
    await reading;
    await assert.rejects(chain.abandonMystery(), /处理中/);
    assert.equal((await fixture.service.checkAndAutoBuyMysteryShop()).reason, 'busy');
    fixture.transport.server.socket = {};
    release();
    await assert.rejects(pending, /账号连接已变化/);
    assert.deepEqual(fixture.transport.calls, ['GetActiveNPC']);
  } finally {
    chain.cleanup();
    fixture.restore();
  }
});

test('核价跨过管理请求预算时不再发送购买或请离', async () => {
  const fixture = loadMysteryFixture();
  const chain = buildAdminChain({ service: fixture.service });
  const clock = fakeClock();
  try {
    fixture.transport.routes.GetActiveNPC = () => {
      clock.advance(10001);
      return { body: activeOffer() };
    };
    await assert.rejects(chain.buyMystery(), /确认已超时/);
    await assert.rejects(chain.abandonMystery(), /确认已超时/);
    assert.deepEqual(fixture.transport.calls, ['GetActiveNPC', 'GetActiveNPC']);
  } finally {
    clock.restore();
    chain.cleanup();
    fixture.restore();
  }
});

test('手动与自动购买都核对成交标记和奖励，自动检查只使用本轮读取', async () => {
  const fixture = loadMysteryFixture();
  const chain = buildAdminChain({ service: fixture.service });
  try {
    fixture.setAutomation({ mystery_shop_auto_buy: true, mystery_shop_allow_gold: true });
    for (const change of [{ npc: { purchased: false } }, { npc: { purchased: true, price: 501 } },
      { npc: { purchased: true, item_type: 2 } }, { npc: { purchased: true, discount: 51 } },
      { npc: { purchased: true, original_price: 1001 } },
      { reward: { item_id: ITEM_ID, count: 0 } }, { reward: { item_id: ITEM_ID + 1, count: 2 } }]) {
      fixture.transport.calls.length = 0;
      const startTime = ++fixture.transport.server.offer.start_time;
      fixture.transport.routes.Buy = () => ({ body: { ...buyReply(), ...change } });
      await assert.rejects(chain.invoke('/api/shop/mystery/buy', { ...confirmation(), startTime }), /回执未确认/);
      const auto = await fixture.service.checkAndAutoBuyMysteryShop();
      assert.equal(auto.skipped, true);
      assert.equal(auto.reason, 'pending');
      assert.deepEqual(fixture.transport.calls, ['GetActiveNPC', 'Buy', 'GetActiveNPC']);
    }
    fixture.transport.calls.length = 0;
    fixture.transport.routes.GetActiveNPC = () => {
      fixture.setAutomation({ mystery_shop_auto_buy: true, mystery_shop_allow_gold: false });
      return { body: activeOffer() };
    };
    assert.equal((await fixture.service.checkAndAutoBuyMysteryShop()).reason, 'changed');
    assert.deepEqual(fixture.transport.calls, ['GetActiveNPC']);
  } finally {
    chain.cleanup();
    fixture.restore();
  }
});

test('重启后同场的未决或已确认操作仍阻止手动及自动重发，新场次可提交', async () => {
  const clock = fakeClock();
  const automation = { mystery_shop_auto_buy: true, mystery_shop_allow_gold: true };
  try {
    for (const mode of ['timeout', 'no-receipt', 'confirmed', 'abandon']) {
      const gid = ++nextGid;
      const first = loadMysteryFixture(gid);
      const original = buildAdminChain({ service: first.service });
      try {
        first.setAutomation(automation);
        if (mode === 'timeout') {
          first.transport.routes.Buy = () => { throw new Error('Request Timeout'); };
          await assert.rejects(original.buyMystery(), /回执未确认/);
        } else if (mode === 'no-receipt') {
          first.transport.routes.Buy = () => ({ body: { npc: { purchased: true } } });
          assert.match((await first.service.checkAndAutoBuyMysteryShop()).error, /回执未确认/);
        } else if (mode === 'confirmed') {
          assert.equal((await first.service.checkAndAutoBuyMysteryShop()).purchased, true);
        } else {
          assert.equal((await original.abandonMystery()).payload.data.abandoned, true);
        }
        assert.equal(buyCount(first.transport) + abandonCount(first.transport), 1);
      } finally {
        original.cleanup();
        first.restore();
      }
      clock.advance(24 * 60 * 60 * 1000);
      const next = loadMysteryFixture(gid);
      const restored = buildAdminChain({ service: next.service });
      try {
        next.setAutomation(automation);
        await assert.rejects(restored.buyMystery(), /不会重复发送/);
        await assert.rejects(restored.abandonMystery(), /不会重复发送/);
        next.transport.server.offer.npc.price++;
        assert.equal((await next.service.checkAndAutoBuyMysteryShop()).reason,
          ['timeout', 'no-receipt'].includes(mode) ? 'pending' : 'processed');
        assert.equal(buyCount(next.transport) + abandonCount(next.transport), 0);
        next.transport.server.offer.start_time++;
        assert.equal((await next.service.checkAndAutoBuyMysteryShop()).purchased, true);
        assert.equal(buyCount(next.transport), 1);
      } finally {
        restored.cleanup();
        next.restore();
      }
    }
  } finally {
    clock.restore();
  }
});

test('神秘商人交易记录不可读时不派发写入', async () => {
  const fixture = loadMysteryFixture();
  const chain = buildAdminChain({ service: fixture.service });
  try {
    const owner = require('../src/services/commerce-ledger').ownership();
    const dir = path.join(DATA_DIR, 'game-actions');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${owner.account}.mystery.json`), '{');
    await assert.rejects(chain.buyMystery(), /记录不可读/);
    assert.deepEqual(fixture.transport.calls, ['GetActiveNPC']);
  } finally {
    chain.cleanup();
    fixture.restore();
  }
});

test.after(() => {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

// ==================== 1. 并发合并 + 60 秒成功缓存边界 ====================

test('面板三次并发读取合并为一次上游，60 秒内命中、到期仅新增一次（活跃商品）', { timeout: 5000 }, async () => {
  const fixture = loadMysteryFixture();
  const chain = buildAdminChain({ service: fixture.service });
  const clock = fakeClock();
  try {
    const [r1, r2, r3] = await Promise.all([
      chain.readMystery(), chain.readMystery(), chain.readMystery(),
    ]);
    for (const r of [r1, r2, r3]) {
      assert.equal(r.status, 200);
      assert.equal(r.payload.ok, true);
    }
    assert.deepEqual(r1.payload.data, r2.payload.data);
    assert.deepEqual(r1.payload.data, r3.payload.data);
    // 三次管理入口派发各自到达 Worker，但上游只读一次（合并发生在服务内）
    assert.equal(chain.proc.sent.filter(m => m.type === 'api_call').length, 3);
    assert.equal(readCount(fixture.transport), 1);

    // 缓存命中：完成后再次读取不再穿透上游
    const hit = await chain.readMystery();
    assert.equal(hit.payload.ok, true);
    assert.equal(readCount(fixture.transport), 1);

    // 原返回字段与原始读取完全一致
    const data = hit.payload.data;
    assert.equal(data.active, true);
    assert.equal(data.npcId, NPC_ID);
    assert.equal(data.itemId, ITEM_ID);
    assert.equal(data.itemName, `物品${ITEM_ID}`);
    assert.equal(data.itemCount, 2);
    assert.equal(data.currencyId, 1001);
    assert.equal(data.currencyName, '金币');
    assert.equal(data.price, 500);
    assert.equal(data.originalPrice, 1000);
    assert.equal(data.discount, 50);
    assert.equal(data.purchased, false);
    assert.equal(data.startTime, 1000);
    assert.equal(data.endTime, 0);

    // 不足 60 秒：不新增请求
    clock.advance(59_999);
    await chain.readMystery();
    assert.equal(readCount(fixture.transport), 1);

    // 达到 60 秒：仅新增一次读取
    clock.advance(1);
    const expired = await chain.readMystery();
    assert.equal(expired.payload.ok, true);
    assert.equal(expired.payload.data.active, true);
    assert.equal(readCount(fixture.transport), 2);
  } finally {
    clock.restore();
    chain.cleanup();
    fixture.restore();
  }
});

test('无活跃商品结果同样合并并发并按 60 秒边界缓存', { timeout: 5000 }, async () => {
  const fixture = loadMysteryFixture();
  fixture.transport.server.offer = emptyReply();
  const chain = buildAdminChain({ service: fixture.service });
  const clock = fakeClock();
  try {
    const reads = await Promise.all([
      chain.readMystery(), chain.readMystery(), chain.readMystery(),
    ]);
    for (const r of reads) {
      assert.equal(r.status, 200);
      assert.equal(r.payload.ok, true);
      assert.equal(r.payload.data.active, false);
    }
    assert.equal(readCount(fixture.transport), 1);

    await chain.readMystery();
    assert.equal(readCount(fixture.transport), 1);

    clock.advance(60_000);
    await chain.readMystery();
    assert.equal(readCount(fixture.transport), 2);
    // 失败不能伪装成空商品：这里缓存的是真实空结果（ok:true），与失败拒绝区分
    const again = await chain.readMystery();
    assert.equal(again.payload.ok, true);
  } finally {
    clock.restore();
    chain.cleanup();
    fixture.restore();
  }
});

// ==================== 2. 上游失败 60 秒冷却，无重试风暴 ====================

test('上游传输失败首轮只尝试一次，冷却期内面板读取零新增上游请求', { timeout: 5000 }, async () => {
  const fixture = loadMysteryFixture();
  fixture.transport.routes.GetActiveNPC = () => { throw new Error('upstream transport down'); };
  const chain = buildAdminChain({ service: fixture.service });
  const clock = fakeClock();
  try {
    // 并发调用共同失败，且只尝试一次
    const results = await Promise.allSettled([
      chain.readMystery(), chain.readMystery(), chain.readMystery(),
    ]);
    for (const r of results) assert.equal(r.status, 'rejected');
    assert.match(results[0].reason.message, /upstream transport down/);
    assert.equal(readCount(fixture.transport), 1);

    // 冷却期内连续读取：拒绝且不新增上游请求
    await assert.rejects(chain.readMystery(), /冷却/);
    await assert.rejects(chain.readMystery(), /冷却/);
    assert.equal(readCount(fixture.transport), 1);

    // 空转时间推移本身不产生后台重试
    clock.advance(30_000);
    assert.equal(readCount(fixture.transport), 1);
    clock.advance(29_999);
    assert.equal(readCount(fixture.transport), 1);

    // 冷却到期：允许一次新读取并成功（失败不能被缓存成假成功或空商品）
    fixture.transport.routes.GetActiveNPC = () => ({ body: fixture.transport.server.offer });
    clock.advance(1);
    const recovered = await chain.readMystery();
    assert.equal(recovered.status, 200);
    assert.equal(recovered.payload.ok, true);
    assert.equal(recovered.payload.data.active, true);
    assert.equal(readCount(fixture.transport), 2);
  } finally {
    clock.restore();
    chain.cleanup();
    fixture.restore();
  }
});

test('重点防护暂停读取神秘商人，结束后无需等待失败冷却', async () => {
  const f = loadMysteryFixture();
  try {
    f.transport.routes.GetActiveNPC = () => {
      throw Object.assign(new Error('deferred'), { code: 'LOCAL_BUSINESS_PAUSED' });
    };
    await assert.rejects(f.service.getMysteryShopForPanel(), { code: 'LOCAL_BUSINESS_PAUSED' });
    f.transport.routes.GetActiveNPC = () => ({ body: activeOffer() });
    assert.equal((await f.service.getMysteryShopForPanel()).npcId, NPC_ID);
    assert.deepEqual(f.transport.calls, ['GetActiveNPC', 'GetActiveNPC']);
  } finally {
    f.restore();
  }
});

test('解码失败与传输失败同样进入冷却，失败不会变成成功或空商品', { timeout: 5000 }, async () => {
  const fixture = loadMysteryFixture();
  fixture.transport.routes.GetActiveNPC = () => ({ body: { __failDecode: true } });
  const chain = buildAdminChain({ service: fixture.service });
  const clock = fakeClock();
  try {
    await assert.rejects(chain.readMystery(), /decode failed/);
    assert.equal(readCount(fixture.transport), 1);

    clock.advance(59_999);
    await assert.rejects(chain.readMystery(), /冷却/);
    assert.equal(readCount(fixture.transport), 1);

    clock.advance(1);
    fixture.transport.routes.GetActiveNPC = () => ({ body: { __failDecode: true } });
    await assert.rejects(chain.readMystery(), /decode failed/);
    assert.equal(readCount(fixture.transport), 2);
  } finally {
    clock.restore();
    chain.cleanup();
    fixture.restore();
  }
});

// ==================== 3. 写后失效（购买 / 请离） ====================

test('购买成功后面板缓存失效，下一次读取重新穿透并拿到新状态', { timeout: 5000 }, async () => {
  const fixture = loadMysteryFixture();
  const chain = buildAdminChain({ service: fixture.service });
  try {
    const warm = await chain.readMystery();
    assert.equal(warm.payload.data.active, true);
    assert.equal(readCount(fixture.transport), 1);

    const buy = await chain.buyMystery();
    assert.equal(buy.status, 200);
    assert.equal(buy.payload.ok, true);
    assert.equal(buy.payload.data.purchased, true);
    assert.equal(buy.payload.data.reward.itemId, ITEM_ID);
    assert.equal(buyCount(fixture.transport), 1);
    assert.equal(readCount(fixture.transport), 2, '手动确认增加一次独立核价');

    // 失效后重新穿透：服务端已清空报价
    const after = await chain.readMystery();
    assert.equal(after.payload.ok, true);
    assert.equal(after.payload.data.active, false);
    assert.equal(readCount(fixture.transport), 3);

    // 新状态入缓存：再次读取命中
    await chain.readMystery();
    assert.equal(readCount(fixture.transport), 3);
  } finally {
    chain.cleanup();
    fixture.restore();
  }
});

test('请离成功同样失效面板缓存，重新穿透一次后命中新缓存', { timeout: 5000 }, async () => {
  const fixture = loadMysteryFixture();
  const chain = buildAdminChain({ service: fixture.service });
  try {
    await chain.readMystery();
    assert.equal(readCount(fixture.transport), 1);

    const abandon = await chain.abandonMystery();
    assert.equal(abandon.status, 200);
    assert.equal(abandon.payload.ok, true);
    assert.deepEqual(abandon.payload.data, { abandoned: true });
    assert.equal(abandonCount(fixture.transport), 1);

    const after = await chain.readMystery();
    assert.equal(after.payload.data.active, false);
    assert.equal(readCount(fixture.transport), 3);

    await chain.readMystery();
    assert.equal(readCount(fixture.transport), 3);
  } finally {
    chain.cleanup();
    fixture.restore();
  }
});

// ==================== 4. 自动购买不受面板缓存/冷却影响 ====================

test('自动检查保持新鲜读取：禁用零请求，货币不允许只读不买，允许时新鲜读+购买并失效面板缓存', { timeout: 5000 }, async () => {
  const fixture = loadMysteryFixture();
  const chain = buildAdminChain({ service: fixture.service });
  try {
    // 禁用：零请求
    fixture.setAutomation({ mystery_shop_auto_buy: false });
    const disabled = await fixture.service.checkAndAutoBuyMysteryShop();
    assert.deepEqual(disabled, { skipped: true, reason: 'disabled' });
    assert.equal(fixture.transport.calls.length, 0);

    // 货币不允许：一次读取、零购买
    fixture.setAutomation({
      mystery_shop_auto_buy: true,
      mystery_shop_allow_gold: false,
    });
    const notAllowed = await fixture.service.checkAndAutoBuyMysteryShop();
    assert.equal(notAllowed.skipped, true);
    assert.equal(notAllowed.reason, 'currency_not_allowed');
    assert.equal(readCount(fixture.transport), 1);
    assert.equal(buyCount(fixture.transport), 0);

    // 允许：先预热面板缓存，自动检查仍做新鲜读取并购买，成交后面板缓存失效
    fixture.setAutomation({
      mystery_shop_auto_buy: true,
      mystery_shop_allow_gold: true,
    });
    const warm = await chain.readMystery();
    assert.equal(warm.payload.data.active, true);
    assert.equal(readCount(fixture.transport), 2);

    const auto = await fixture.service.checkAndAutoBuyMysteryShop();
    assert.equal(auto.skipped, undefined);
    assert.equal(auto.purchased, true);
    assert.equal(auto.offer.npcId, NPC_ID);
    assert.equal(readCount(fixture.transport), 3, '自动检查未被面板缓存挡住');
    assert.equal(buyCount(fixture.transport), 1);

    const afterBuy = await chain.readMystery();
    assert.equal(afterBuy.payload.data.active, false);
    assert.equal(readCount(fixture.transport), 4, '自动买成交后面板缓存已失效');

    // 已购后的空报价不能执行请离，直接清空测试缓存。
    fixture.service.invalidatePanelMysteryCache();
    let failNextRead = true;
    const realRoute = fixture.transport.routes.GetActiveNPC;
    fixture.transport.routes.GetActiveNPC = () => {
      if (failNextRead) {
        failNextRead = false;
        throw new Error('panel read upstream down');
      }
      return realRoute();
    };
    await assert.rejects(chain.readMystery(), /panel read upstream down/);
    assert.equal(readCount(fixture.transport), 5);
    await assert.rejects(chain.readMystery(), /冷却/);
    assert.equal(readCount(fixture.transport), 5);

    const autoAfterCooldown = await fixture.service.checkAndAutoBuyMysteryShop();
    assert.equal(autoAfterCooldown.skipped, true);
    assert.equal(autoAfterCooldown.reason, 'inactive');
    assert.equal(readCount(fixture.transport), 6, '冷却只约束面板，不约束自动检查');
    assert.equal(buyCount(fixture.transport), 1);
  } finally {
    chain.cleanup();
    fixture.restore();
  }
});

// ==================== 5. 写失败不扰动缓存/冷却；成功写入解除冷却 ====================

test('预算明确未发送和业务拒绝均释放操作记录，保留缓存或失败冷却；成功写入解除冷却', { timeout: 5000 }, async () => {
  const fixture = loadMysteryFixture();
  const chain = buildAdminChain({ service: fixture.service });
  try {
    // 预热缓存
    await chain.readMystery();
    assert.equal(readCount(fixture.transport), 1);

    fixture.transport.routes.Buy = () => { throw Object.assign(new Error('budget'), { isGovernedRejection: true, governedReason: 'budget_total' }); };
    await assert.rejects(chain.buyMystery(), /尚未发出/);
    const hitAfterFailedBuy = await chain.readMystery();
    assert.equal(hitAfterFailedBuy.payload.ok, true);
    assert.equal(hitAfterFailedBuy.payload.data.active, true);
    assert.equal(readCount(fixture.transport), 2);

    fixture.service.invalidatePanelMysteryCache();
    fixture.transport.routes.GetActiveNPC = () => { throw new Error('read upstream down'); };
    await assert.rejects(chain.readMystery(), /read upstream down/);
    assert.equal(readCount(fixture.transport), 3);

    // 手动请离独立核价，写失败后面板读仍受冷却保护。
    fixture.transport.routes.GetActiveNPC = () => ({ body: activeOffer() });
    fixture.transport.routes.Abandon = () => { throw Object.assign(new Error('rejected'), { isServerBusinessError: true, serverErrorCode: 123 }); };
    await assert.rejects(chain.abandonMystery(), /游戏拒绝/);
    await assert.rejects(chain.readMystery(), /冷却/);
    assert.equal(readCount(fixture.transport), 4);

    // 成功写入同时解除失败冷却：下一次面板读取立即可获取新状态
    fixture.transport.routes.Buy = () => {
      fixture.transport.routes.GetActiveNPC = () => ({ body: emptyReply() });
      return { body: buyReply() };
    };
    const buy = await chain.buyMystery();
    assert.equal(buy.payload.ok, true);
    const immediate = await chain.readMystery();
    assert.equal(immediate.status, 200);
    assert.equal(immediate.payload.ok, true);
    assert.equal(immediate.payload.data.active, false);
    assert.equal(readCount(fixture.transport), 6);
  } finally {
    chain.cleanup();
    fixture.restore();
  }
});

// ==================== 6. 路由前置拒绝零 Worker 读取 ====================

test('离线前置拒绝与权限拒绝均零 Worker 读取', { timeout: 5000 }, async () => {
  const workerReads = { count: 0 };

  // 离线前置拒绝：本地连接状态判定，不触达 Worker
  {
    const routes = new Map();
    const app = {
      get: (url, handler) => routes.set(url, handler),
      post: (url, handler) => routes.set(url, handler),
    };
    registerAdminMysteryShopRoutes({
      app,
      provider: {
        getStatus: () => ({ connection: { connected: false } }),
        getMysteryShop: () => { workerReads.count += 1; return {}; },
      },
      getAccountIdFromRequest: () => 'acct-1',
      canAccessAccount: () => true,
      sendProviderError: (_res, err) => { throw err; },
    });
    let status = 200;
    let payload;
    const res = {
      status(code) { status = code; return res; },
      json(data) { payload = data; },
    };
    await routes.get('/api/shop/mystery')({ body: {} }, res);
    assert.equal(status, 200);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /账号未运行/);
    assert.equal(workerReads.count, 0);
  }

  // 权限拒绝：403，零 Worker 读取
  {
    const routes = new Map();
    const app = {
      get: (url, handler) => routes.set(url, handler),
      post: (url, handler) => routes.set(url, handler),
    };
    registerAdminMysteryShopRoutes({
      app,
      provider: {
        getStatus: () => ({ connection: { connected: true } }),
        getMysteryShop: () => { workerReads.count += 1; return {}; },
      },
      getAccountIdFromRequest: () => 'acct-1',
      canAccessAccount: () => false,
      sendProviderError: (_res, err) => { throw err; },
    });
    let status = 200;
    let payload;
    const res = {
      status(code) { status = code; return res; },
      json(data) { payload = data; },
    };
    await routes.get('/api/shop/mystery')({ body: {} }, res);
    assert.equal(status, 403);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /无权访问/);
    assert.equal(workerReads.count, 0);
  }
});

// ==================== 7. Worker 接线范围自检 ====================

test('Worker 面板读取走缓存，购买和请离走核价', () => {
  const caseStart = workerSrc.indexOf("case 'getMysteryShop':");
  assert.ok(caseStart >= 0, "case 'getMysteryShop' exists");
  const caseEnd = workerSrc.indexOf("case '", caseStart + 10);
  const block = workerSrc.slice(caseStart, caseEnd);
  assert.match(block, /getMysteryShopForPanel\(\)/);
  assert.ok(!/await\s+getActiveMysteryShop\(\)/.test(block),
    '面板 case 不得直调原始读取');

  // 购买与请离必须经过新鲜读取核价。
  const buyStart = workerSrc.indexOf("case 'buyMysteryShopGoods':");
  const buyEnd = workerSrc.indexOf("case '", buyStart + 10);
  assert.ok(workerSrc.slice(buyStart, buyEnd).includes("confirmMysteryShop('buy', args[0], args[1])"));
  const abandonStart = workerSrc.indexOf("case 'abandonMysteryShop':");
  const abandonEnd = workerSrc.indexOf("case '", abandonStart + 10);
  assert.ok(workerSrc.slice(abandonStart, abandonEnd).includes("confirmMysteryShop('abandon', args[0], args[1])"));

  // 自动购买链保持原始新鲜读取（调度侧仍直调 checkAndAutoBuyMysteryShop）
  assert.ok(workerSrc.includes("require('../services/mystery-shop')"));
});


for (const [route, method, args] of [
  ['', 'getMysteryShop', ['acct-1']],
  ['/buy', 'buyMysteryShopGoods', ['acct-1', confirmedQuote()]],
  ['/abandon', 'abandonMysteryShop', ['acct-1', confirmedQuote()]],
]) {
  for (const [change, expected] of [['connection', 409], ['revoked', 403], ['binding', 403]]) {
    for (const failed of [false, true]) {
      test(`神秘商人 ${method} 丢弃 ${change} 后的旧${failed ? '失败' : '成功'}`, async () => {
        let handler; let finish; let dispatches = 0;
        let scope = 'worker-1'; let permitted = true; let account = 'acct-1';
        const register = (url, callback) => { if (url === `/api/shop/mystery${route}`) handler = callback; };
        registerAdminMysteryShopRoutes({
          app: { get: register, post: register },
          provider: {
            getStatus: () => ({ connection: { connected: true } }),
            getGamePanelReadScope: () => scope,
            [method]: (...input) => {
              assert.deepEqual(input, args);
              dispatches++;
              if (dispatches > 1) return { current: true };
              return new Promise((resolve, reject) => {
                finish = () => failed ? reject(new Error('old error')) : resolve({ old: true });
              });
            },
          },
          getAccountIdFromRequest: () => account,
          canAccessAccount: () => permitted,
          sendProviderError: (res, err) => res.status(502).json({ error: err.message }),
        });
        const invoke = async () => {
          let status = 200; let payload;
          const res = { status(code) { status = code; return res; }, json(body) { payload = body; } };
          await handler({ body: confirmation() }, res);
          return { status, payload };
        };
        const pending = invoke();
        if (change === 'connection') scope = 'worker-2';
        if (change === 'revoked') permitted = false;
        if (change === 'binding') account = 'acct-2';
        assert.equal(typeof finish, 'function');
        finish();
        const stale = await pending;
        assert.equal(stale.status, expected);
        assert.equal(stale.payload.ok, false);
        assert.doesNotMatch(JSON.stringify(stale.payload), /old/);
        if (change === 'revoked') {
          assert.equal((await invoke()).status, 403);
          assert.equal(dispatches, 1);
        }
        permitted = true;
        account = 'acct-1';
        assert.deepEqual(await invoke(), { status: 200, payload: { ok: true, data: { current: true } } });
        assert.equal(dispatches, 2);
      });
    }
  }
}


test('神秘商人在派发前发现连接代次变化或撤权时不访问 Worker', async () => {
  for (const [change, code] of [['connection', 409], ['permission', 403]]) {
    let handler; let reads = 0; let allowed = true; let status;
    registerAdminMysteryShopRoutes({
      app: { get() {}, post: (url, callback) => { if (url.endsWith('/buy')) handler = callback; } },
      provider: {
        getStatus: () => ({ connection: { connected: true } }),
        getGamePanelReadScope: () => {
          reads++;
          if (change === 'permission') allowed = false;
          return change === 'connection' ? String(reads) : 'worker-1';
        },
        buyMysteryShopGoods: () => assert.fail('过期请求不能派发'),
      },
      getAccountIdFromRequest: () => 'acct-1',
      canAccessAccount: () => allowed,
      sendProviderError: (_res, failure) => { throw failure; },
    });
    const res = { status(value) { status = value; return res; }, json() {} };
    await handler({ body: confirmation() }, res);
    assert.equal(status, code);
  }
});
