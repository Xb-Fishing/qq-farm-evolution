const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Readable } = require('node:stream');

const filename = path.join(__dirname, '../src/services/wx-login/native-protocol.js');
const source = fs.readFileSync(filename, 'utf8');
const transientCodes = ['EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'];
const empty = { dns: { domainlist: [] } };
const ok = data => ({ ok: true, status: 200, json: async () => data });
const networkError = code => new TypeError('fetch failed', { cause: Object.assign(new Error('fixture-private-network'), { code }) });
const rejected = error => () => Promise.reject(error);

async function recovered(operation, interruption) {
  try {
    return await operation;
  } catch (error) {
    assert.notEqual(error, interruption, 'the injected transient error interrupted discovery');
    throw error;
  }
}

function fixture(...answers) {
  return networkFixture({}, null, ...answers);
}

function networkFixture(env, axios, ...answers) {
  const calls = [];
  const timers = new Map();
  const module = { exports: {} };
  vm.runInNewContext(`${source}\nexports.fixtureTargets = targets;`, {
    module, exports: module.exports, Buffer, AbortController, SyntaxError, process: { env },
    require(name) {
      if (['node:crypto', 'node:url', 'node:stream/consumers'].includes(name)) return require(name);
      if (name === 'axios') return axios;
      if (name === './transient-read') return require('../src/services/wx-login/transient-read');
      assert.equal(name, 'node:net');
      return { isIP: require('node:net').isIP };
    },
    setTimeout(callback, delay) {
      const id = Symbol('timer');
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    async fetch(requestUrl, options) {
      calls.push({ requestUrl, options });
      assert.ok(answers.length, 'unexpected discovery request');
      return answers.shift()(options.signal);
    },
  }, { filename });
  return {
    calls, timers,
    async targets(kind, exchange) { return structuredClone(await module.exports.fixtureTargets(kind, exchange)); },
    expire(expectedDelay = env.https_proxy || env.HTTPS_PROXY ? 5000 : 3000) {
      assert.equal(timers.size, 1);
      const { callback, delay } = timers.values().next().value;
      assert.equal(delay, expectedDelay);
      callback();
    },
  };
}

function failure(kind, discoveryFailure, httpStatus) {
  return error => {
    assert.equal(error.message, 'WeChat node discovery failed');
    assert.equal(error.wxStage, 'node_discovery');
    assert.equal(error.discoveryKind, kind);
    assert.equal(error.discoveryFailure, discoveryFailure);
    assert.equal(error.httpStatus, httpStatus);
    assert.equal(error.cause, undefined);
    return true;
  };
}

function domain(name, proto, ips, ports) {
  return { name: `${name}cloud.weixin.com`, iplist: ips.map(ip => ({ ip })),
    protocollist: [{ name: proto, portlist: ports }] };
}

test('HTTPDNS selects each direction and preserves IP and preferred port order', async () => {
  const data = { dns: { domainlist: [
    domain('short', 'http', ['192.0.2.1'], [80, 5000, 12345]),
    domain('long', 'mmtlsovertcp', ['192.0.2.3', '192.0.2.2'], [80, 443, 8080]),
  ] } };
  const f = fixture(() => ok(data), () => ok(data));
  assert.deepEqual(await f.targets('long'), [
    { ip: '192.0.2.3', port: 8080 }, { ip: '192.0.2.3', port: 443 }, { ip: '192.0.2.3', port: 80 },
    { ip: '192.0.2.2', port: 8080 }, { ip: '192.0.2.2', port: 443 }, { ip: '192.0.2.2', port: 80 },
  ]);
  assert.deepEqual(await f.targets('short'), [{ ip: '192.0.2.1', port: 5000 }, { ip: '192.0.2.1', port: 80 }]);
  assert.equal(f.calls.length, 2);
  assert.equal(f.timers.size, 0);
});

for (const kind of ['long', 'short']) {
  test(`${kind} HTTPDNS retries only one identical GET with a fresh signal on transient failure`, async () => {
    const candidate = domain(kind, kind === 'long' ? 'mmtlsovertcp' : 'http', ['192.0.2.1'], [8080]);
    for (const code of transientCodes) {
      const interruption = networkError(code);
      const f = fixture(rejected(interruption), () => ok({ dns: { domainlist: [candidate] } }));
      const [discovery] = await Promise.allSettled([f.targets(kind)]);
      assert.equal(f.calls.length, 2, 'a transient transport failure must trigger one retry');
      if (discovery.status === 'rejected') throw discovery.reason;
      assert.deepEqual(discovery.value, [{ ip: '192.0.2.1', port: 8080 }]);
      const [first, second] = f.calls;
      assert.notEqual(first.options.signal, second.options.signal);
      for (const { requestUrl, options } of f.calls) {
        const { signal, ...request } = options;
        assert.equal(requestUrl, first.requestUrl);
        const target = new URL(requestUrl);
        assert.equal(target.protocol, 'https:');
        assert.equal(target.hostname, 'aedns.weixin.qq.com');
        assert.equal(target.pathname, '/cgi-bin/default/getdns');
        assert.deepEqual(structuredClone(request), {
          headers: { 'User-Agent': 'MicroMessenger Client' }, redirect: 'manual',
        });
        assert.equal(signal.aborted, false);
      }
      assert.equal(f.timers.size, 0);
    }
    const failed = fixture(rejected(networkError('ECONNRESET')), rejected(networkError('ETIMEDOUT')));
    await assert.rejects(failed.targets(kind), failure(kind, 'transient_network'));
    assert.equal(failed.calls.length, 2);
    assert.equal(failed.timers.size, 0);
  });

  test(`${kind} HTTPDNS rejects explicit HTTP errors before reading the body or using fallback`, async () => {
    for (const status of [403, 302, 503]) {
      let reads = 0;
      const f = fixture(() => ({ ok: false, status, json: async () => { reads++; return empty; } }));
      await assert.rejects(f.targets(kind), failure(kind, 'http_status', status));
      assert.equal(reads, 0);
      assert.equal(f.calls.length, 1);
      assert.equal(f.calls[0].options.signal.aborted, true);
      assert.equal(f.timers.size, 0);
    }
  });

  test(`${kind} HTTPDNS recovers when the first HTTP 200 JSON body is interrupted by UND_ERR_SOCKET`, async () => {
    const port = kind === 'long' ? 8080 : 5000;
    const candidate = domain(kind, kind === 'long' ? 'mmtlsovertcp' : 'http', ['192.0.2.1'], [port]);
    const f = fixture(
      () => ({ ok: true, status: 200, json: rejected(networkError('UND_ERR_SOCKET')) }),
      () => ok({ dns: { domainlist: [candidate] } }),
    );
    let candidates;
    await assert.doesNotReject(async () => { candidates = await f.targets(kind); });
    assert.deepEqual(candidates, [{ ip: '192.0.2.1', port }]);
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[1].requestUrl, f.calls[0].requestUrl);
    assert.notEqual(f.calls[1].options.signal, f.calls[0].options.signal);
    assert.equal(f.timers.size, 0);
  });

  test(`${kind} HTTPDNS classifies two interrupted HTTP 200 JSON bodies as a transient network failure`, async () => {
    const interruptedBody = () => ({ ok: true, status: 200, json: rejected(networkError('UND_ERR_SOCKET')) });
    const f = fixture(interruptedBody, interruptedBody);
    await assert.rejects(f.targets(kind), failure(kind, 'transient_network'));
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[1].requestUrl, f.calls[0].requestUrl);
    assert.notEqual(f.calls[1].options.signal, f.calls[0].options.signal);
    assert.equal(f.timers.size, 0);
  });

  test(`${kind} HTTPDNS retains original fallback for valid empty candidates`, async () => {
    const domainWithoutIps = domain(kind, kind === 'long' ? 'mmtlsovertcp' : 'http', [], [80]);
    const f = fixture(() => ok(empty), () => ok({ dns: { domainlist: [domainWithoutIps] } }));
    const fallback = await f.targets(kind);
    assert.equal(fallback.length, 1);
    assert.equal(require('node:net').isIP(fallback[0].ip), 4);
    assert.equal(fallback[0].port, kind === 'long' ? 8080 : 80);
    assert.deepEqual(await f.targets(kind), fallback);
    assert.equal(f.calls.length, 2);
  });
}

const waitForAbort = signal => new Promise((resolve, reject) => {
  signal.addEventListener('abort', () => reject(signal.reason), { once: true });
});

test('HTTPDNS timeout covers response headers and recovers with a new signal', async () => {
  const f = fixture(waitForAbort, () => ok(empty));
  const pending = f.targets('long');
  const outcome = pending.catch(error => error);
  f.expire();
  assert.equal((await outcome)[0].port, 8080);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].options.signal.aborted, true);
  assert.equal(f.calls[1].options.signal.aborted, false);
  assert.equal(f.timers.size, 0);
});

test('HTTPDNS stalls reading JSON within the same deadline and exhausts the retry budget', async () => {
  const startedReading = [];
  const stallBody = signal => ({ ok: true, status: 200, json() {
    startedReading.shift()();
    return waitForAbort(signal);
  } });
  const readingFirst = new Promise(resolve => startedReading.push(resolve));
  const readingSecond = new Promise(resolve => startedReading.push(resolve));
  const f = fixture(stallBody, stallBody);
  const outcome = f.targets('short').catch(error => error);
  const firstTimer = f.timers.keys().next().value;
  await readingFirst;
  assert.equal(f.timers.keys().next().value, firstTimer);
  f.expire();
  await readingSecond;
  assert.notEqual(f.timers.keys().next().value, firstTimer);
  f.expire();
  failure('short', 'timeout')(await outcome);
  assert.equal(f.calls.length, 2);
  assert.notEqual(f.calls[0].options.signal, f.calls[1].options.signal);
  assert.equal(f.timers.size, 0);
});

test('HTTPDNS retries an identified transient transport failure while reading JSON', async () => {
  const interruption = networkError('ECONNRESET');
  const f = fixture(() => ({ ok: true, json: rejected(interruption) }), () => ok(empty));
  assert.equal((await recovered(f.targets('short'), interruption))[0].port, 80);
  assert.equal(f.calls.length, 2);
});

test('HTTPDNS fails safely on unknown network errors, bad JSON and malformed node lists', async () => {
  const cases = [
    [rejected(networkError('ENOTFOUND')), 'network'],
    [() => ({ ok: true, json: rejected(new SyntaxError('fixture-private-body')) }), 'invalid_json'],
    ...[null, {}, { dns: { domainlist: {} } }, { dns: { domainlist: [null] } },
      ...[
        { name: 'longcloud.weixin.com' },
        domain('long', 'mmtlsovertcp', ['fixture-private-host'], [8080]),
        domain('long', 'mmtlsovertcp', ['192.0.2.1'], ['8080']),
      ].map(entry => ({ dns: { domainlist: [entry] } })),
    ].map(data => [() => ok(data), 'invalid_structure']),
  ];
  for (const [answer, reason] of cases) {
    const f = fixture(answer);
    await assert.rejects(f.targets('long'), failure('long', reason));
    assert.equal(f.calls.length, 1);
    assert.equal(f.timers.size, 0);
  }
});

test('HTTPS discovery works when the environment requires an HTTPS proxy and direct DNS fails', async () => {
  const requests = [];
  const env = { HTTPS_PROXY: 'fixture-proxy' };
  const f = networkFixture(env, {
    async get(url, options) {
      requests.push({ url, options });
      return { status: 200, data: Readable.from([Buffer.from(JSON.stringify(empty))]) };
    },
  }, rejected(networkError('EAI_AGAIN')), rejected(networkError('EAI_AGAIN')));
  assert.equal((await f.targets('long')).length, 1);
  assert.equal(f.calls.length, 0);
  assert.equal(requests.length, 1);
  const { url, options } = requests[0];
  const target = new URL(url);
  assert.equal(target.protocol, 'https:');
  assert.equal(target.hostname, 'aedns.weixin.qq.com');
  assert.equal(target.pathname, '/cgi-bin/default/getdns');
  assert.deepEqual(Object.fromEntries(target.searchParams), {
    clientversion: '0', devicetype: 'Windows', uin: '0', format: 'json',
  });
  assert.deepEqual(Object.keys(options.headers), ['User-Agent']);
  assert.equal(options.maxRedirects, 0);
  assert.equal(options.responseType, 'stream');
  assert.equal(options.signal.aborted, false);
  assert.equal(f.timers.size, 0);
});

test('只有通用代理环境变量时，节点查询仍交给支持代理和排除列表的适配器', async () => {
  for (const env of [
    { ALL_PROXY: 'fixture-proxy' },
    { all_proxy: 'fixture-secondary' },
    { ALL_PROXY: 'socks5://', HTTPS_PROXY: 'fixture-proxy' },
  ]) {
    let reads = 0;
    const f = networkFixture(env, {
      async get(_url, options) {
        reads++;
        assert.equal(options.maxRedirects, 0);
        assert.equal(Object.hasOwn(options, 'proxy'), false);
        return { status: 200, data: Readable.from([JSON.stringify(empty)]) };
      },
    });
    assert.equal((await f.targets('long')).length, 1);
    assert.equal(reads, 1);
    assert.deepEqual(f.calls, []);
    assert.equal(f.timers.size, 0);
  }
});

test('不支持的代理协议不降级到直连，错误不带代理地址', async () => {
  let calls = 0;
  const f = networkFixture({ all_proxy: 'socks5h://' }, {
    async get() { calls++; },
  });
  await assert.rejects(f.targets('long'), failure('long', 'unsupported_proxy'));
  assert.equal(calls, 0);
  assert.deepEqual(f.calls, []);
  assert.equal(f.timers.size, 0);
});

test('HTTPS discovery via proxy never retries a refusal, switches to plaintext or ignores TLS errors', async () => {
  const env = { https_proxy: 'fixture-proxy' };
  for (const status of [301, 403, 407, 503, null]) {
    let issued = 0;
    let closed = 0;
    const f = networkFixture(env, {
      async get(_url, options) {
        issued++;
        if (!status) throw networkError('CERT_HAS_EXPIRED');
        assert.equal(options.validateStatus(status), true);
        return { status, data: { destroy() { closed++; } } };
      },
    });
    await assert.rejects(f.targets('short'), failure('short', status ? 'http_status' : 'network', status ?? undefined));
    assert.equal(issued, 1);
    assert.equal(closed, status ? 1 : 0);
    assert.equal(f.calls.length, 0);
    assert.equal(f.timers.size, 0);
  }
});

test('HTTPS discovery retries a prematurely closed proxy stream once and reuses only complete node lists', async () => {
  const data = { dns: { domainlist: [
    domain('long', 'mmtlsovertcp', ['192.0.2.1'], [8080]),
    domain('short', 'http', ['192.0.2.2'], [443]),
  ] } };
  const requests = [];
  const f = networkFixture({ HTTPS_PROXY: 'fixture-proxy' }, {
    async get(url, { signal }) {
      requests.push({ url, signal });
      if (requests.length === 1) return interruptedProxyResponse();
      return { status: 200, data: Readable.from([JSON.stringify(data)]) };
    },
  });
  const exchange = {};
  assert.deepEqual(await f.targets('long', exchange), [{ ip: '192.0.2.1', port: 8080 }]);
  assert.deepEqual(await f.targets('short', exchange), [{ ip: '192.0.2.2', port: 443 }]);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].url, requests[0].url);
  assert.notEqual(requests[1].signal, requests[0].signal);
  assert.equal(f.calls.length, 0);
  assert.equal(f.timers.size, 0);
});

function interruptedProxyResponse() {
  const data = new Readable({ read() {} });
  data.push(Buffer.from('{"dns":{"domainlist":['));
  setImmediate(() => data.destroy()); // The proxy closes before the end of an HTTP 200 body.
  return { status: 200, data };
}

test('HTTPS discovery stops on a second interruption, explicit refusal or complete malformed proxy body', async () => {
  const denied = () => ({ status: 403, data: Readable.from([]) });
  const malformed = () => ({ status: 200, data: Readable.from(['{']) });
  for (const [responses, reason, status] of [
    [[interruptedProxyResponse, interruptedProxyResponse], 'transient_network'],
    [[interruptedProxyResponse, denied], 'http_status', 403],
    [[malformed], 'invalid_json'],
  ]) {
    let requests = 0;
    const f = networkFixture({ https_proxy: 'fixture-proxy' }, {
      async get() { return responses[requests++](); },
    });
    await assert.rejects(f.targets('short'), failure('short', reason, status));
    assert.equal(requests, responses.length);
    assert.equal(f.calls.length, 0);
    assert.equal(f.timers.size, 0);
  }
});

test('HTTPS proxy stalls are bounded and each retry uses a fresh signal', async () => {
  const signals = [];
  const f = networkFixture({ HTTPS_PROXY: 'fixture-proxy' }, {
    get(_url, { signal }) {
      signals.push(signal);
      return waitForAbort(signal);
    },
  });
  const result = f.targets('long').catch(error => error);
  f.expire();
  await new Promise(resolve => setImmediate(resolve));
  f.expire(8000);
  failure('long', 'timeout')(await result);
  assert.equal(signals.length, 2);
  assert.notEqual(signals[0], signals[1]);
  assert.ok(signals.every(signal => signal.aborted));
  assert.equal(f.calls.length, 0);
  assert.equal(f.timers.size, 0);
});

test('代理节点查询首次超时后为慢响应保留八秒，成功后释放定时器且不再请求', async () => {
  const signals = [];
  let respond;
  const f = networkFixture({ https_proxy: 'fixture-proxy' }, {
    get(_url, { signal }) {
      signals.push(signal);
      if (signals.length === 1) return waitForAbort(signal);
      return new Promise(resolve => { respond = resolve; });
    },
  });
  const pending = f.targets('short');
  f.expire(5000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(signals.length, 2);
  assert.equal(signals[0].aborted, true);
  assert.equal(f.timers.size, 1);
  const delay = f.timers.values().next().value.delay;
  if (delay <= 6000) f.expire(delay);
  else respond({ status: 200, data: Readable.from([JSON.stringify({ dns: { domainlist: [
    domain('short', 'http', ['192.0.2.5'], [5000]),
  ] } })]) });
  assert.equal(signals[1].aborted, false);
  assert.deepEqual(await pending, [{ ip: '192.0.2.5', port: 5000 }]);
  assert.equal(delay, 8000);
  assert.equal(f.timers.size, 0);
  assert.equal(f.calls.length, 0);
});

test('one Code exchange uses both valid node lists from one HTTPS response, without sharing across exchanges', async () => {
  const data = { dns: { domainlist: [
    domain('long', 'mmtlsovertcp', ['192.0.2.1'], [8080]),
    domain('short', 'http', ['192.0.2.2'], [80, 443]),
  ] } };
  const exchange = {};
  const f = fixture(() => ok(data), rejected(networkError('UND_ERR_SOCKET')), rejected(networkError('UND_ERR_SOCKET')));
  assert.equal((await f.targets('long', exchange))[0].ip, '192.0.2.1');
  const [short] = await Promise.allSettled([f.targets('short', exchange)]);
  assert.equal(f.calls.length, 1, 'the second lookup would fail even though both lists were available');
  assert.deepEqual(short.value, [{ ip: '192.0.2.2', port: 443 }, { ip: '192.0.2.2', port: 80 }]);
  await assert.rejects(f.targets('long', {}), failure('long', 'transient_network'));
  assert.equal(f.calls.length, 3);
});

test('missing, unsupported or invalid short nodes still require a fresh lookup and respect its refusal', async () => {
  for (const extra of [[], [domain('short', 'http', ['bad-ip'], [80])],
    [domain('short', 'other', ['192.0.2.5'], [80])], [domain('short', 'http', ['192.0.2.6'], [12345])]]) {
    const exchange = {};
    const data = { dns: { domainlist: [domain('long', 'mmtlsovertcp', ['192.0.2.1'], [443]), ...extra] } };
    const f = fixture(() => ok(data), () => ({ ok: false, status: 403 }));
    await f.targets('long', exchange);
    await assert.rejects(f.targets('short', exchange), failure('short', 'http_status', 403));
    assert.equal(f.calls.length, 2);
  }
});

function addressFailure(...codes) {
  const attempts = codes.map(code => Object.assign(new Error('simulated address'), { code }));
  return Object.assign(new AggregateError(attempts, 'multiple addresses'), { code: codes[0] });
}

test('多地址节点查询可从首地址无路由和后续超时中恢复，直连和代理均只补读一次', async () => {
  const transient = addressFailure('ENETUNREACH', 'ETIMEDOUT');
  const interrupted = new TypeError('fetch failed', { cause: transient });
  const direct = fixture(rejected(interrupted), () => ok(empty));
  assert.equal((await direct.targets('long'))[0].port, 8080);
  assert.equal(direct.calls.length, 2);
  assert.notEqual(direct.calls[0].options.signal, direct.calls[1].options.signal);
  let calls = 0;
  const proxied = networkFixture({ HTTPS_PROXY: 'fixture-proxy' }, {
    async get() {
      if (++calls === 1) throw Object.assign(new Error('proxy transport', { cause: transient }), { code: transient.code });
      return { status: 200, data: Readable.from([JSON.stringify(empty)]) };
    },
  });
  assert.equal((await proxied.targets('short'))[0].port, 80);
  assert.equal(calls, 2);
  assert.equal(proxied.calls.length, 0);
  const both = fixture(rejected(interrupted), rejected(interrupted));
  await assert.rejects(both.targets('long'), failure('long', 'transient_network'));
  assert.equal(both.calls.length, 2);
  for (const f of [direct, proxied, both]) assert.equal(f.timers.size, 0);
});

test('多地址查询任一地址明确拒绝、证书失败或未知原因时均不补读', async () => {
  for (const code of ['ECONNREFUSED', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'OTHER', undefined]) {
    const group = addressFailure('ETIMEDOUT', code);
    const f = fixture(rejected(new TypeError('fetch failed', { cause: group })), () => ok(empty));
    await assert.rejects(f.targets('short'), failure('short', 'network'));
    assert.equal(f.calls.length, 1);
    assert.equal(f.timers.size, 0);
  }
});

test('节点查询在取消后不补读，也不接受已失效请求的迟到结果', async () => {
  for (const outcome of ['transient', 'ok']) {
    let active = true;
    const f = fixture(() => {
      active = false;
      if (outcome === 'transient') throw networkError('ETIMEDOUT');
      return ok(empty);
    }, () => ok(empty));
    const exchange = { checkCurrent() { if (!active) throw new Error('cancelled'); } };
    await assert.rejects(f.targets('long', exchange), /cancelled/);
    assert.equal(f.calls.length, 1);
    assert.equal(f.timers.size, 0);
  }
});

test('地址顺序不改变补读判定，代理与直连均尊重取消和明确拒绝', async () => {
  for (const code of ['ENETUNREACH', 'EHOSTUNREACH', 'ECONNREFUSED', 'CERT_HAS_EXPIRED', 'ABORT_ERR']) {
    for (const order of [[code, 'ETIMEDOUT'], ['ETIMEDOUT', code]]) {
      const group = addressFailure(...order);
      const retry = ['ENETUNREACH', 'EHOSTUNREACH'].includes(code);
      let attempts = 0;
      const proxied = networkFixture({ ALL_PROXY: 'fixture-proxy' }, {
        async get() {
          if (++attempts === 1) throw group;
          return { status: 200, data: Readable.from([JSON.stringify(empty)]) };
        },
      });
      const direct = fixture(rejected(new TypeError('fetch failed', { cause: group })), () => ok(empty));
      for (const f of [proxied, direct]) {
        if (retry) assert.equal((await f.targets('short'))[0].port, 80);
        else await assert.rejects(f.targets('short'), failure('short', 'network'));
        assert.equal(f.timers.size, 0);
      }
      assert.equal(attempts, retry ? 2 : 1);
      assert.equal(direct.calls.length, attempts);
      assert.equal(proxied.calls.length, 0);
    }
  }
});

test('节点查询超时和明确拒绝同时到达时，超时不能掩盖拒绝', async () => {
  for (const error of [
    new TypeError('fetch failed', { cause: addressFailure('ETIMEDOUT', 'ECONNREFUSED') }),
    networkError('CERT_HAS_EXPIRED'),
    Object.assign(new Error('proxy refused'), { code: 'ETIMEDOUT', response: { status: 407 } }),
  ]) {
    const f = fixture(() => { f.expire(); throw error; }, () => ok(empty));
    await assert.rejects(f.targets('long'), failure('long', 'network'));
    assert.equal(f.calls.length, 1);
    assert.equal(f.timers.size, 0);
  }
});

test('取消和拒绝同时返回时，所有 HTTP 状态字段都阻止节点补读', async () => {
  for (const field of ['response', 'status', 'statusCode', 'httpStatus']) {
    for (const code of ['ERR_CANCELED', 'ABORT_ERR']) {
      const error = Object.assign(new Error('fixture'), { code, [field]: field === 'response' ? { status: 407 } : 407 });
      const f = fixture(() => { f.expire(); throw error; }, () => ok(empty));
      await assert.rejects(f.targets('long'), failure('long', 'network'));
      assert.equal(f.calls.length, 1);
      assert.equal(f.timers.size, 0);
    }
  }
});
