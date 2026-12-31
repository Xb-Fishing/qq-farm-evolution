const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const webRequire = createRequire(path.resolve(__dirname, '../../web/package.json'));
const ts = webRequire('typescript');

function fixture() {
  const listeners = {};
  const timers = new Map();
  const sent = [];
  let time = 100000;
  let timerId = 0;
  let status = 200;
  let response;
  const { ref, computed } = webRequire('vue');
  const session = ref('test-session');
  const owner = computed(() => session.value ? Symbol('feedback session') : undefined);
  const storage = new Map([['admin_token', 'test-session']]);
  class Element {
    constructor(tag = 'BUTTON') { this.tagName = tag; }
    closest() { return this; }
    hasAttribute() { return false; }
    getAttribute() { return null; }
  }
  const window = { location: { pathname: '/friends/private-name', origin: 'https://panel.example.invalid' }, addEventListener: (key, fn) => { listeners[key] = fn; } };
  const document = { visibilityState: 'visible', addEventListener: (key, fn) => { listeners[key] = fn; } };
  const globals = { window, document, Element, Uint8Array, AbortController, URL,
    crypto: require('node:crypto').webcrypto,
    Date: { now: () => time },
    localStorage: { getItem: key => storage.get(key) || null },
    setTimeout: fn => { const id = ++timerId; timers.set(id, fn); return id; },
    clearTimeout: id => timers.delete(id),
    fetch: async (url, config) => { sent.push({ url, config }); return response || { ok: status === 200, status }; },
  };
  function load(file, imports = {}) {
    const output = ts.transpileModule(fs.readFileSync(path.resolve(__dirname, '../../web/src', file), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const module = { exports: {} };
    vm.runInNewContext(output, { ...globals, exports: module.exports, module,
      require: name => { if (!(name in imports)) throw new Error('Unexpected import'); return imports[name]; },
    }, { filename: file });
    return module.exports;
  }
  const feedback = load('utils/daily-feedback.ts');
  feedback.installDailyFeedback(token => token === session.value ? owner.value : undefined);
  return { feedback, listeners, sent, timers, storage, load, session,
    replace: token => { session.value = token; storage.set('admin_token', token); },
    respond: value => { response = value; },
    click: () => listeners.click({ target: new Element() }),
    advance: ms => { time += ms; }, fail: () => { status = 503; } };
}

test('真实前端收集器只上传点击类别和随机关联号，不收集页面参数或元素文本', async () => {
  const f = fixture();
  f.click();
  const trace = f.feedback.currentFeedbackTrace();
  assert.match(trace, /^[a-f\d-]{36}$/);
  await f.feedback.flushFeedback();
  assert.equal(f.sent.length, 1);
  const events = JSON.parse(f.sent[0].config.body).events;
  assert.deepEqual(events, [{ kind: 'click', page: 'friends', target: 'button', trace }]);
  assert.doesNotMatch(f.sent[0].config.body, /private-name|test-session|token|password/);
  assert.equal(f.sent[0].config.headers['x-admin-token'], 'test-session');
  f.advance(5001);
  assert.equal(f.feedback.currentFeedbackTrace(), '');
});

function loadApi(f) {
  const toast = { error() {}, warning() {} };
  return f.load('api/index.ts', {
    '@vueuse/core': { useStorage: key => key === 'admin_token' ? f.session : { value: 'game-1' } },
    'axios': { __esModule: true, default: webRequire('axios') },
    '@/stores/toast': { useToastStore: () => toast },
    '@/utils/daily-feedback': f.feedback,
    '@/utils/safe-redirect': f.load('utils/safe-redirect.ts'),
    '@/utils/request-diagnostics': f.load('utils/request-diagnostics.ts'),
  }).default;
}

test('真实 Axios 入口将点击关联号交给后端，网络错误产生固定类别反馈', async () => {
  const f = fixture();
  f.click();
  const api = loadApi(f);
  let trace;
  api.defaults.adapter = async (config) => {
    trace = config.headers['x-feedback-id'];
    return { data: { ok: true }, status: 200, statusText: 'OK', config, headers: {} };
  };
  await api.get('/api/friends');
  assert.equal(trace, f.feedback.currentFeedbackTrace());
  api.defaults.adapter = async (config) => { throw Object.assign(new Error('private-response'), { config, request: {}, code: 'ECONNABORTED' }); };
  await assert.rejects(api.get('/api/friends'));
  await f.feedback.flushFeedback();
  const events = JSON.parse(f.sent[0].config.body).events;
  assert.ok(events.some(row => row.category === 'request_timeout' && row.trace === trace && row.operation === 'friend_query' && row.failurePhase === 'transport'));
  assert.doesNotMatch(f.sent[0].config.body, /private-response/);
});

test('迟到的超时和服务器错误只关联请求发出时的点击，保留原请求的阶段和操作', async () => {
  const f = fixture();
  const api = loadApi(f);
  for (const category of ['request_timeout', 'http_error']) {
    f.click();
    const original = f.feedback.currentFeedbackTrace();
    api.defaults.adapter = async config => {
      assert.equal(config.headers.get('x-feedback-id'), original);
      f.advance(20000);
      if (category === 'request_timeout') f.click();
      assert.notEqual(f.feedback.currentFeedbackTrace(), original);
      const failure = category === 'http_error' ? { response: { status: 503 } } : { request: {}, code: 'ECONNABORTED' };
      throw Object.assign(new Error('private-response'), { config, ...failure });
    };
    await assert.rejects(api.get('/api/friends'), /private-response/);
    await f.feedback.flushFeedback();
    const event = JSON.parse(f.sent.at(-1).config.body).events.find(row => row.kind === 'client_error');
    assert.equal(event.trace, original);
    assert.equal(event.category, category);
    assert.equal(event.operation, 'friend_query');
    assert.equal(event.failurePhase, category === 'http_error' ? 'http_response' : 'transport');
  }
});

test('无点击或无效关联号的请求失败不借用后续点击，脚本异常仍关联当前点击', async () => {
  const f = fixture();
  const api = loadApi(f);
  for (const headers of [{}, { 'x-feedback-id': 'private-invalid-header' }]) {
    f.advance(5001);
    api.defaults.adapter = async config => {
      f.click();
      throw Object.assign(new Error('private-response'), { config, request: {} });
    };
    await assert.rejects(api.get('/api/friends', { headers }), /private-response/);
    f.advance(501);
    f.feedback.recordClientFailure('script_error');
    await f.feedback.flushFeedback();
    const body = f.sent.at(-1).config.body;
    assert.doesNotMatch(body, /private-invalid-header|private-response|test-session/);
    const { events } = JSON.parse(body);
    assert.ok(!events.find(row => row.category === 'network_error').trace);
    assert.equal(events.find(row => row.category === 'script_error').trace, f.feedback.currentFeedbackTrace());
  }
});

test('background panel deferrals do not toast repeatedly; manual actions and unexpected failures still report', async () => {
  const f = fixture();
  const axios = webRequire('axios');
  const warnings = [];
  const { default: api, getPanelReadDeferral } = f.load('api/index.ts', {
    '@vueuse/core': { useStorage: () => ({ value: '' }) },
    'axios': { __esModule: true, default: axios },
    '@/stores/toast': { useToastStore: () => ({ error: message => warnings.push(message) }) },
    '@/utils/daily-feedback': f.feedback,
    '@/utils/safe-redirect': f.load('utils/safe-redirect.ts'),
    '@/utils/request-diagnostics': f.load('utils/request-diagnostics.ts'),
  });
  let status = 409;
  let payload = { ok: false, code: 'LOCAL_BUSINESS_PAUSED', error: '重点防护期间暂缓读取' };
  api.defaults.adapter = async config => {
    throw new axios.AxiosError('response failed', axios.AxiosError.ERR_BAD_REQUEST, config, undefined, {
      config, headers: {}, status, statusText: 'fixture', data: payload,
    });
  };
  for (let n = 0; n < 3; n++) {
    await assert.rejects(api.get('/api/bag'), error => getPanelReadDeferral(error) === payload.error);
  }
  assert.deepEqual(warnings, []);
  await assert.rejects(api.post('/api/bag/use'));
  assert.deepEqual(warnings, [payload.error]);
  status = 500;
  payload = { ok: false, error: 'unexpected service failure' };
  await assert.rejects(api.get('/api/bag'));
  assert.equal(warnings.at(-1), '服务器错误 500 fixture');
});

test('上报失败不递归或重试风暴，后续交互重送；登出后不收集', async () => {
  const f = fixture();
  f.fail();
  f.click();
  await f.feedback.flushFeedback();
  assert.equal(f.sent.length, 1);
  f.advance(1000);
  f.click();
  await f.feedback.flushFeedback();
  assert.equal(f.sent.length, 2);
  assert.equal(JSON.parse(f.sent[1].config.body).events.length, 2);
  f.storage.clear();
  f.click();
  await f.feedback.flushFeedback();
  assert.equal(f.sent.length, 2);
});

test('管理员切换丢弃旧队列、点击及节流状态，游戏账号切换保留同一会话的记录', async () => {
  const f = fixture();
  f.click();
  const original = f.feedback.currentFeedbackTrace();
  f.storage.set('current_account_id', 'game-2');
  assert.equal(f.feedback.currentFeedbackTrace(), original);
  f.feedback.recordClientFailure('script_error');
  f.fail();
  await f.feedback.flushFeedback();
  assert.equal(JSON.parse(f.sent[0].config.body).events.length, 2);
  f.replace('next-session');
  assert.equal(f.feedback.currentFeedbackTrace(), '');
  await f.feedback.flushFeedback();
  assert.equal(f.sent.length, 1);
  f.feedback.recordClientFailure('vue_error');
  f.click();
  await f.feedback.flushFeedback();
  const { body, headers } = f.sent.at(-1).config;
  assert.equal(headers['x-admin-token'], 'next-session');
  assert.equal(body.includes(original), false);
  assert.doesNotMatch(body, /test-session|next-session|game-2/);
  assert.deepEqual(JSON.parse(body).events.map(e => e.category || e.kind), ['vue_error', 'click']);
});

test('存储变化早于登录状态同步或先登出再登录，旧点击都不会发给下一位管理员', async () => {
  for (const token of ['', 'next-session']) {
    const f = fixture();
    f.click();
    f.storage.set('admin_token', token);
    await f.feedback.flushFeedback();
    assert.equal(f.sent.length, 0);
    f.replace('next-session');
    await f.feedback.flushFeedback();
    assert.equal(f.sent.length, 0);
    f.click();
    await f.feedback.flushFeedback();
    assert.equal(JSON.parse(f.sent[0].config.body).events.length, 1);
  }
});

test('旧会话上报的迟到失败不回填新队列，也不解除新会话的在途锁', async () => {
  function deferred() {
    const handles = {};
    handles.promise = new Promise((resolve, reject) => { handles.resolve = resolve; handles.reject = reject; });
    return handles;
  }
  for (const reject of [false, true]) {
    const f = fixture();
    const oldRequest = deferred();
    const newRequest = deferred();
    f.click();
    const oldTrace = f.feedback.currentFeedbackTrace();
    f.respond(oldRequest.promise);
    const old = f.feedback.flushFeedback();
    f.replace('next-session');
    f.click();
    f.respond(newRequest.promise);
    const fresh = f.feedback.flushFeedback();
    assert.equal(f.sent.length, 2);
    assert.equal(f.sent[1].config.body.includes(oldTrace), false);
    f.click();
    if (reject) oldRequest.reject(new Error('offline'));
    else oldRequest.resolve({ ok: false, status: 503 });
    await old;
    await f.feedback.flushFeedback();
    assert.equal(f.sent.length, 2);
    newRequest.resolve({ ok: true, status: 200 });
    await fresh;
    await f.feedback.flushFeedback();
    assert.equal(f.sent.length, 3);
    assert.equal(JSON.parse(f.sent[2].config.body).events.length, 1);
    assert.equal(f.sent[2].config.body.includes(oldTrace), false);
  }
});

test('管理员切换后旧 API 超时和服务器错误不进入新会话反馈', async () => {
  for (const failure of [{ request: {}, code: 'ECONNABORTED' }, { response: { status: 503 } }]) {
    const f = fixture();
    const api = loadApi(f);
    f.click();
    api.defaults.adapter = async config => {
      f.replace('next-session');
      f.click();
      throw Object.assign(new Error('late-response'), { config, ...failure });
    };
    await assert.rejects(api.get('/api/friends'), /late-response/);
    await f.feedback.flushFeedback();
    assert.equal(f.sent.length, 1);
    assert.deepEqual(JSON.parse(f.sent[0].config.body).events.map(e => e.kind), ['click']);
  }
});

for (const change of ['api-stale', 'logout-restore', 'switch-restore']) {
  test(`发送和接收时校验同一管理会话，隔离旧请求和恢复同名令牌（${change}）`, async () => {
    const f = fixture();
    const apiSession = { value: f.session.value };
    const api = loadApi({ ...f, session: apiSession });
    f.click();
    const original = f.feedback.currentFeedbackTrace();
    api.defaults.adapter = async config => {
      assert.equal(config.headers.get('x-feedback-id'), original);
      f.replace(change === 'logout-restore' ? '' : 'another-session');
      if (change === 'switch-restore') f.click();
      if (change !== 'api-stale') f.replace(apiSession.value);
      f.click();
      throw Object.assign(new Error('late-response'), { config, request: {}, code: 'ECONNABORTED' });
    };
    await assert.rejects(api.get('/api/friends'), /late-response/);
    if (change === 'api-stale') {
      api.defaults.adapter = async config => {
        assert.ok(!config.headers.get('x-feedback-id'));
        throw Object.assign(new Error('unsynced'), { config, response: { status: 503 } });
      };
      await assert.rejects(api.get('/api/friends'), /unsynced/);
    }
    await f.feedback.flushFeedback();
    const { events } = JSON.parse(f.sent.at(-1).config.body);
    assert.deepEqual(events.map(e => e.kind), ['click']);
    assert.notEqual(events[0].trace, original);
  });
}
