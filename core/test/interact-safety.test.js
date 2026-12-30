const assert = require('node:assert/strict');
const test = require('node:test');
const { createAdminAccountAccess } = require('../src/controllers/admin-account-access');
const { registerAdminFriendRoutes } = require('../src/controllers/admin-friend-routes');
const { createAdminRouteHelpers } = require('../src/controllers/admin-route-helpers');

const PAUSE_CODE = 'LOCAL_BUSINESS_PAUSED';
const PAUSE_MESSAGE = '当前处于重点防护，业务请求已暂停，请到点后重试';
const INTERACT_ROUTE = ['gamepb.interactpb.InteractService', 'InteractRecords'];

function interactRouteHarness() {
  let handler;
  const calls = [];
  const account = { id: 'account-a', username: 'owner' };
  const state = { accountId: account.id, connected: true, scope: 'generation-1', read: async () => [] };
  const store = { getGlobalWxConfig: () => ({}), getAccounts: () => ({ accounts: [account] }) };
  const provider = {
    resolveAccountId: ref => ref === 'alias' ? state.accountId : ref,
    getStatus: id => { calls.push(['status', id]); return { connection: { connected: state.connected } }; },
    getGamePanelReadScope: id => { calls.push(['scope', id]); return state.scope; },
    getInteractRecords: id => { calls.push(['read', id]); return state.read(); },
  };
  registerAdminFriendRoutes({
    app: {
      get: (url, get) => { if (url === '/api/interact-records') handler = get; },
      post() {},
    },
    ...createAdminAccountAccess({ store, getProvider: () => provider }),
    provider,
    store,
    ...createAdminRouteHelpers({}),
  });
  return {
    account, state, calls,
    reads: () => calls.filter(([method]) => method === 'read'),
    async request(ref = 'alias', username = 'owner') {
      const response = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; },
      };
      await handler({ headers: { 'x-account-id': ref }, currentUser: { username, role: 'user' } }, response);
      return { status: response.statusCode, body: response.body };
    },
  };
}

test('访客管理 GET 先验证账号和归属，再读取当前连接的记录', async () => {
  const h = interactRouteHarness();
  assert.equal((await h.request('')).status, 400);
  assert.equal((await h.request('alias', 'other')).status, 403);
  assert.deepEqual(h.calls, []);

  const records = [{ key: '10-20-1-0', visitorGid: 20 }];
  h.state.read = async () => records;
  assert.deepEqual(await h.request(), { status: 200, body: { ok: true, data: records } });
  h.state.read = async () => [];
  assert.deepEqual(await h.request(), { status: 200, body: { ok: true, data: [] } });
  h.state.connected = false;
  assert.equal((await h.request()).status, 409);
  h.state.connected = true;
  h.state.scope = null;
  assert.equal((await h.request()).status, 409);
  assert.deepEqual(h.reads(), [['read', 'account-a'], ['read', 'account-a']]);
});

for (const [name, change, expectedStatus] of [
  ['归属转交', h => { h.account.username = 'other'; }, 403],
  ['别名重新绑定', h => { h.state.accountId = 'account-b'; }, 403],
  ['连接换代', h => { h.state.scope = 'generation-2'; }, 409],
]) {
  test(`访客管理 GET 丢弃${name}后的迟到成功和失败`, async () => {
    for (const fail of [false, true]) {
      const h = interactRouteHarness();
      let settle;
      h.state.read = () => new Promise((resolve, reject) => {
        const privateInput = 'private-visitor-fixture';
        settle = () => fail ? reject(new Error(privateInput)) : resolve([{ nick: privateInput }]);
      });
      const pending = h.request();
      assert.deepEqual(h.reads(), [['read', 'account-a']]);
      change(h);
      settle();
      const response = await pending;
      assert.equal(response.status, expectedStatus);
      assert.deepEqual(Object.keys(response.body).sort(), ['error', 'ok']);
      assert.equal(response.body.ok, false);
      assert.doesNotMatch(JSON.stringify(response.body), /private-visitor-fixture/);
      assert.equal(h.reads().length, 1);
    }
  });
}

test('访客管理 GET 对未知结构和异常脱敏，保留固定冷却和暂缓提示', async () => {
  const h = interactRouteHarness();
  const failure = { status: 500, body: { ok: false, error: '加载访客记录失败' } };
  for (const invalid of [undefined, { records: ['private-visitor-fixture'] }, [null]]) {
    h.state.read = async () => invalid;
    assert.deepEqual(await h.request(), failure);
  }
  h.state.read = async () => { throw new Error('private-visitor-fixture'); };
  assert.deepEqual(await h.request(), failure);
  const cooldown = '访客记录接口暂停请求，请稍后再试';
  h.state.read = async () => { throw new Error(cooldown); };
  assert.deepEqual(await h.request(), { status: 500, body: { ok: false, error: cooldown } });
  h.state.read = async () => { throw Object.assign(new Error('private-visitor-fixture'), { code: PAUSE_CODE }); };
  assert.deepEqual(await h.request(), {
    status: 409,
    body: { ok: false, code: PAUSE_CODE, error: PAUSE_MESSAGE },
  });
  assert.equal(h.reads().length, 6);
});

function providerErrorResponse(error) {
  const { sendProviderError } = createAdminRouteHelpers({});
  const response = {
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; },
  };
  sendProviderError(response, error);
  return { status: response.statusCode, body: response.body };
}

function mockModule(filename, exports) {
  return { id: filename, filename, loaded: true, exports, paths: [] };
}

function loadInteractService(sendMsgAsync, sleep = async () => {}) {
  const servicePath = require.resolve('../src/services/interact');
  const gameConfigPath = require.resolve('../src/config/gameConfig');
  const networkPath = require.resolve('../src/utils/network');
  const protoPath = require.resolve('../src/utils/proto');
  const utilsPath = require.resolve('../src/utils/utils');
  const paths = [servicePath, gameConfigPath, networkPath, protoPath, utilsPath];
  const previous = new Map(paths.map(file => [file, require.cache[file]]));
  const warnings = [];

  require.cache[gameConfigPath] = mockModule(gameConfigPath, {
    getFruitName: () => '',
    getPlantByFruitId: () => null,
    getPlantById: () => null,
    getPlantName: () => '',
  });
  require.cache[networkPath] = mockModule(networkPath, { sendMsgAsync });
  require.cache[protoPath] = mockModule(protoPath, {
    types: {
      InteractRecordsRequest: {
        create: value => value,
        encode: () => ({ finish: () => Buffer.alloc(0) }),
      },
      InteractRecordsReply: { decode: value => value },
    },
  });
  require.cache[utilsPath] = mockModule(utilsPath, {
    logWarn: (...args) => warnings.push(args),
    sleep,
    toNum: value => Number(value) || 0,
    toTimeSec: value => Number(value) || 0,
  });
  delete require.cache[servicePath];

  return {
    service: require(servicePath),
    warnings,
    restore() {
      for (const file of paths) {
        if (previous.get(file)) require.cache[file] = previous.get(file);
        else delete require.cache[file];
      }
    },
  };
}

test('访客记录失败后停止请求，不改猜其他 RPC 路由', async () => {
  const calls = [];
  const fixture = loadInteractService(async (service, method) => {
    calls.push([service, method]);
    throw new Error('unknown upstream response');
  });

  try {
    await assert.rejects(fixture.service.getInteractRecords(), /已停止请求/);
    await assert.rejects(fixture.service.getInteractRecords(), /暂停请求/);
    assert.deepEqual(calls, [INTERACT_ROUTE]);
  } finally {
    fixture.restore();
  }
});

for (const code of [PAUSE_CODE, undefined]) {
  test(`访客记录透传本地暂缓并在最小间隔后恢复读取（${code ?? '仅消息'}）`, async t => {
    let now = 100_000;
    t.mock.method(Date, 'now', () => now);
    const paused = new Error(code ? '本地请求暂缓' : PAUSE_MESSAGE);
    if (code) paused.code = code;
    const calls = [];
    const sleeps = [];
    const fixture = loadInteractService(async (service, method) => {
      calls.push({ route: [service, method], now });
      if (calls.length === 1) throw paused;
      return { body: { records: [] } };
    }, async delay => {
      sleeps.push(delay);
      now += delay;
    });
    try {
      const first = fixture.service.getInteractRecords();
      const concurrent = fixture.service.getInteractRecords();
      for (const result of await Promise.allSettled([first, concurrent])) {
        assert.equal(result.status, 'rejected');
        assert.equal(result.reason.code, PAUSE_CODE);
        assert.deepEqual(providerErrorResponse(new Error(result.reason.message)), {
          status: 409,
          body: { ok: false, code: PAUSE_CODE, error: PAUSE_MESSAGE },
        });
      }
      assert.deepEqual(fixture.warnings, []);
      assert.deepEqual(calls, [{ route: INTERACT_ROUTE, now: 100_000 }]);

      now += 200;
      assert.deepEqual(await fixture.service.getInteractRecords(), []);
      assert.deepEqual(sleeps, [300]);
      assert.deepEqual(calls, [
        { route: INTERACT_ROUTE, now: 100_000 },
        { route: INTERACT_ROUTE, now: 100_500 },
      ]);
      now += 59_999;
      assert.deepEqual(await fixture.service.getInteractRecords(), []);
      assert.equal(calls.length, 2);

      now += 1;
      assert.deepEqual(await fixture.service.getInteractRecords(), []);
      assert.deepEqual(calls[2], { route: INTERACT_ROUTE, now: 160_500 });
    } finally {
      fixture.restore();
    }
  });
}

for (const [name, error] of [
  ['相似上游消息', new Error(`上游拒绝: ${PAUSE_MESSAGE}`)],
  ['服务端业务错误', Object.assign(new Error(PAUSE_MESSAGE), {
    isServerBusinessError: true,
    serverErrorCode: 42,
  })],
]) {
  test(`访客记录对${name}保留一分钟失败冷却`, async t => {
    let now = 100_000;
    t.mock.method(Date, 'now', () => now);
    const calls = [];
    const fixture = loadInteractService(async (service, method) => {
      calls.push([service, method]);
      if (calls.length === 1) throw error;
      return { body: { records: [] } };
    });
    try {
      await assert.rejects(fixture.service.getInteractRecords(), failure => {
        assert.match(failure.message, /已停止请求/);
        assert.equal(providerErrorResponse(failure).status, 500);
        return true;
      });
      assert.equal(fixture.warnings.length, 1);
      now += 59_999;
      await assert.rejects(fixture.service.getInteractRecords(), /暂停请求/);
      assert.deepEqual(calls, [INTERACT_ROUTE]);

      now += 1;
      assert.deepEqual(await fixture.service.getInteractRecords(), []);
      assert.deepEqual(calls, [INTERACT_ROUTE, INTERACT_ROUTE]);
    } finally {
      fixture.restore();
    }
  });
}

test('访客记录合并并发读取并复用一分钟本地缓存', async () => {
  let calls = 0;
  let finishRequest;
  const fixture = loadInteractService(() => {
    calls += 1;
    return new Promise(resolve => { finishRequest = resolve; });
  });

  try {
    const first = fixture.service.getInteractRecords();
    const concurrent = fixture.service.getInteractRecords();
    assert.equal(calls, 1);
    finishRequest({
      body: {
        records: [{ server_time: 10, action_type: 1, visitor_gid: 20 }],
      },
    });

    const [left, right] = await Promise.all([first, concurrent]);
    assert.equal(left.length, 1);
    assert.deepEqual(right, left);
    assert.deepEqual(await fixture.service.getInteractRecords(), left);
    assert.equal(calls, 1);
    assert.equal(fixture.service.INTERACT_RECORDS_CACHE_MS, 60_000);
  } finally {
    fixture.restore();
  }
});
