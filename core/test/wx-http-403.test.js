'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { WxLoginService } = require('../src/services/wx-login/service');
const { registerQrSession } = require('../src/services/wx-login/qr-registration');

// No live login, account storage, or upstream requests in these checks.
async function registered(mode = 'ok') {
  const socket = new EventEmitter();
  const frames = [];
  socket.readyState = 1;
  socket.terminate = () => {
    socket.readyState = 3;
    socket.emit('close');
  };
  socket.ping = body => {
    frames.push(JSON.parse(body));
    if (frames.length === 1 || mode === 'ok') queueMicrotask(() => socket.emit('pong'));
    else if (mode === 'throw') throw new Error('connection interrupted');
    else if (mode === 'close') queueMicrotask(() => socket.terminate());
  };
  const registration = await registerQrSession({
    connect() { queueMicrotask(() => socket.emit('open')); return socket; },
    timeoutMs: mode === 'timeout' ? 30 : 1000,
  });
  const session = { registration, guid: registration.guid, oauthCode: 'one-use', cookies: new Map() };
  return { session, socket, frames };
}

function denied(code = -107) {
  const headers = new Headers();
  headers.append('set-cookie', 'openid=discard');
  headers.append('set-cookie', 'accesstoken=discard');
  return new Response(JSON.stringify({ code, msg: 'private-response' }), { status: 403, headers });
}

test('微信 HTTP 403 回调只发一次，手机确认后先等原连接的新应答', async t => {
  const svc = new WxLoginService();
  const { session, socket, frames } = await registered('manual');
  t.after(() => svc.destroy(session));
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return denied(); });
  socket.emit('pong'); // An unsolicited frame before confirmation cannot grant the next check.
  const pending = svc.confirm(session);
  const rejected = assert.rejects(pending, error => error.wxStage === 'oauth_callback'
    && error.wxCode === 403 && error.upstreamCode === -107 && /HTTP 403/.test(error.message)
    && !/private-response|discard|微信内确认/.test(error.message));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 0);
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[1], frames[0]);
  socket.emit('pong');
  await rejected;
  assert.equal(session.registration.active(), false);
  assert.equal(session.cookies.size, 0);
  assert.equal(session.openid, undefined);
  assert.equal(session.oauthCode, undefined);
  await assert.rejects(svc.confirm(session));
  assert.equal(calls, 1);
});

test('微信 HTTP 403 防回归，取消、断线、超时、写失败或迟到的应答都不能兑换', async t => {
  const svc = new WxLoginService();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return denied(); });
  for (const mode of ['close', 'throw', 'timeout', 'cancel', 'race']) {
    const { session, socket, frames } = await registered(mode);
    const rejected = assert.rejects(svc.confirm(session), { wxStage: 'qr_registration' });
    if (mode === 'race') socket.emit('pong');
    if (mode === 'cancel' || mode === 'race') svc.destroy(session);
    await rejected;
    socket.emit('pong');
    assert.equal(session.registration.active(), false, mode);
    assert.equal(frames.length, 2, mode);
    assert.equal(calls, 0, mode);
  }
});

test('微信 HTTP 403 续期和换取登录凭据分开处理，保留最近一次成功滚动的凭据', async t => {
  const svc = new WxLoginService();
  const stages = ['refresh_token', 'login_buffer'];
  const before = { accessToken: randomUUID(), refreshToken: randomUUID() };
  const after = { accessToken: randomUUID(), refreshToken: randomUUID() };
  let phase;
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    calls++;
    if (phase === stages[1] && new URL(url).pathname.endsWith('refresh_token_auth')) {
      return Response.json({ code: 0, userInfo: after });
    }
    return denied(40188); // An HTTP refusal is not a successful business response.
  });
  for (phase of stages) {
    calls = 0;
    const session = { openid: 'fixture', loginBuffer: 'prior', accesstoken: before.accessToken, refreshtoken: before.refreshToken, cookies: new Map() };
    const saved = [];
    const rotated = phase === stages[1];
    await assert.rejects(svc.refreshLoginBuffer(session, {
      onCredentialsRefreshed: async info => saved.push(info.refreshtoken),
    }), error => error.wxStage === phase && error.httpStatus === 403
      && /HTTP 403/.test(error.message) && !/private-response|40188|重新扫码/.test(error.message)
      && [before, after].every(pair => !Object.values(pair).some(value => error.message.includes(value))));
    assert.equal(calls, rotated ? 2 : 1);
    assert.deepEqual(saved, rotated ? [after.refreshToken] : []);
    assert.equal(session.refreshtoken, (rotated ? after : before).refreshToken);
    assert.equal(session.accesstoken, (rotated ? after : before).accessToken);
    assert.equal(session.loginBuffer, 'prior');
    assert.equal(session.cookies.size, 0, 'refused requests cannot replace the active cookie jar');
  }
});

test('手机取消的 403 不属于 HTTP 拒绝，不能启动回调', async t => {
  const svc = new WxLoginService();
  const { session, frames } = await registered();
  t.after(() => svc.destroy(session));
  delete session.oauthCode;
  t.mock.method(globalThis, 'fetch', async () => new Response('window.wx_errcode=403;'));
  assert.equal(await svc.poll(session), 'cancelled');
  assert.equal(session.oauthCode, undefined);
  assert.equal(frames.length, 1);
});

// Only synthetic responses. No game connection, scanner or account store.
function load(name, deps, fetch) {
  const filename = path.join(__dirname, '../src/services', name + '.js');
  const exports = {};
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module: { exports }, exports, Buffer, Headers, URL, URLSearchParams, Error,
    AbortController, fetch, setTimeout, clearTimeout,
    require(key) {
      if (key === 'node:crypto') return require(key);
      assert.ok(Object.hasOwn(deps, key), key);
      return deps[key];
    },
  }, { filename });
  return exports;
}

function fixture(fetch, createSession = session) {
  const { WxLoginService } = load('wx-login/service', {
    './transient-read': require('../src/services/wx-login/transient-read'),
    './qr-registration': {}, './native-protocol': {}, './qr-poll': require('../src/services/wx-login/qr-poll'),
  }, fetch);
  const logs = [];
  const incidents = [];
  class Scan extends WxLoginService {
    async createQrSession() { return { session: createSession(), qr: Buffer.from('image') }; }
    async fetchUserInfo() { return {}; }
  }
  const adapter = load('wx-login-adapter', {
    './wx-login/service': { WxLoginService: Scan },
    './logger': { createModuleLogger: () => ({ warn: (_, detail) => logs.push(detail) }) },
    './evolution-issue-inbox': { recordRuntimeIssue: key => incidents.push(key) },
    '../models/store': {},
  });
  return { service: new WxLoginService(), adapter, logs, incidents };
}

const session = () => ({ guid: 'b'.repeat(32), oauthCode: 'one-use', cookies: new Map() });
const networkError = (code = 'ECONNRESET') => new TypeError('private-transport', {
  cause: Object.assign(new Error('private-cause'), { code }),
});
function interrupted(status, stall = false) {
  const headers = new Headers();
  for (const key of ['openid', 'accesstoken', 'refreshtoken']) headers.append('set-cookie', key + '=' + randomUUID());
  if (status === 302) headers.set('location', '/unrelated');
  const body = new ReadableStream({ start(controller) { if (!stall) controller.error(networkError()); } });
  return new Response(body, { status, headers });
}
const bufferOk = () => Response.json({ code: 0, ext_info: { list_s: { login_buffer: { value: ['new'] } } } });

for (const status of [200, 302]) {
  test('微信回调 ' + status + ' 已给齐凭据时正文断流不影响后续兑换', async () => {
    const calls = [];
    const { service } = fixture(async url => {
      calls.push(new URL(url).pathname);
      return calls.length === 1 ? interrupted(status) : bufferOk();
    });
    assert.equal((await service.confirm(session())).loginBuffer, 'new');
    assert.deepEqual(calls, ['/pc_yyb/pcyyb_oauth', '/pc_yyb_auth/pcyyb_get_wx_login_buffer_auth']);
  });
}

for (const stage of ['oauth_callback', 'login_buffer']) {
  test('扫码 ' + stage + ' 已收到 HTTP 403，正文中断或挂起仍终止本次扫码', { timeout: 3000 }, async () => {
    for (const stall of [false, true]) {
      const calls = [];
      const { adapter, logs, incidents } = fixture(async url => {
        const callback = new URL(url).pathname.endsWith('/pcyyb_oauth');
        calls.push(callback ? 'oauth_callback' : 'login_buffer');
        if (stage === 'login_buffer' && callback) {
          return new Response(null, { status: 302, headers: [['set-cookie', 'openid=a'], ['set-cookie', 'accesstoken=b']] });
        }
        return interrupted(403, stall);
      });
      const id = (await adapter.getQRCode('owner')).Data.Uuid;
      const check = () => adapter.checkQR(id, 'owner');
      const both = await Promise.all([check(), check()]);
      const next = await check();
      assert.equal(next.Success, false);
      assert.deepEqual(calls, stage === 'login_buffer' ? ['oauth_callback', 'login_buffer'] : ['oauth_callback']);
      assert.equal(adapter.getWxSessionInfo(id, 'owner'), null);
      assert.ok(both.every(r => r.definitive && !r.Success && r.wxStage === stage
        && r.httpStatus === 403 && /HTTP 403/.test(r.Message)));
      assert.deepEqual(logs.map(row => [row.stage, row.httpStatus]), [[stage, 403]]);
      assert.equal(incidents.length, 1);
      assert.doesNotMatch(JSON.stringify([both, logs, next]), /private-|one-use/);
    }
  });
}

test('微信续期或缓冲兑换的 403 不因响应体断流丢失，保留已滚动凭据', async () => {
  for (const stage of ['refresh_token', 'login_buffer']) {
    let count = 0;
    const rotated = stage === 'login_buffer';
    const newer = { accessToken: randomUUID(), refreshToken: randomUUID() };
    const { service } = fixture(async () => {
      if (++count === 1 && rotated) return Response.json({ code: 0, userInfo: newer });
      return interrupted(403);
    });
    const pending = { openid: 'id', refreshtoken: 'old', accesstoken: 'prior', cookies: new Map() };
    await assert.rejects(service.refreshLoginBuffer(pending), error =>
      error.wxStage === stage && error.httpStatus === 403 && /HTTP 403/.test(error.message)
      && (error.tokenRefreshSucceeded === true) === rotated);
    assert.equal(count, rotated ? 2 : 1);
    assert.equal(pending.refreshtoken, rotated ? newer.refreshToken : 'old');
    assert.equal(pending.cookies.size, 0);
  }
});

test('扫码缓冲遇到临时故障不自动重发，用户重试只发缓冲兑换', async () => {
  for (const status of [0, 502, 503, 504]) {
    let count = 0;
    const { adapter, logs, incidents } = fixture(async () => {
      count++;
      if (count === 1) return new Response(null, { status: 302, headers: [['set-cookie', 'openid=a'], ['set-cookie', 'accesstoken=b']] });
      if (count === 2 && status) return new Response(null, { status });
      if (count === 2) throw networkError();
      return bufferOk();
    });
    const id = (await adapter.getQRCode('owner')).Data.Uuid;
    const first = await adapter.checkQR(id, 'owner');
    assert.equal(first.Success, false);
    assert.equal(first.definitive, false);
    assert.equal(first.wxStage, 'login_buffer');
    assert.ok(first.resumeForMs > 0 && first.resumeForMs <= 300_000);
    assert.equal((await adapter.checkQR(id, 'another-owner')).resumeForMs, undefined);
    assert.equal(adapter.getWxSessionInfo(id, 'owner').confirmed, false);
    assert.equal(count, 2);
    assert.doesNotMatch(first.Message, /private-|one-use/);
    assert.deepEqual(logs.map(row => [row.stage, row.httpStatus]), [['login_buffer', status || null]]);
    assert.equal(incidents.length, 0);
    const retry = () => adapter.checkQR(id, 'owner');
    const resumed = await Promise.all([retry(), retry()]);
    assert.ok(resumed.every(result => result.Success && !result.resumeForMs));
    assert.equal(count, 3);
    adapter.cancelWxSession(id, 'owner');
  }
});

test('扫码拒绝、未知网络故障、业务错误或半截响应不能继续兑换', async () => {
  for (const fail of [
    () => interrupted(403), () => interrupted(200), () => new Response('invalid'),
    () => Response.json({ code: -101 }), () => { throw networkError('unknown'); },
  ]) {
    let count = 0;
    const { adapter } = fixture(async () => ++count === 1 ? interrupted(302) : fail());
    const id = (await adapter.getQRCode('owner')).Data.Uuid;
    const failure = await adapter.checkQR(id, 'owner');
    assert.equal(failure.resumeForMs, undefined);
    assert.equal(failure.definitive, true);
    assert.equal(adapter.getWxSessionInfo(id, 'owner'), null);
    assert.equal((await adapter.checkQR(id, 'owner')).Success, false);
    assert.equal(count, 2);
  }
});

test('凭据已过期时，即使扫码会话尚未到期也不继续兑换', async () => {
  let count = 0;
  const active = session();
  const { adapter } = fixture(async () => ++count === 1 ? interrupted(302) : new Response(null, { status: 503 }), () => active);
  const id = (await adapter.getQRCode('owner')).Data.Uuid;
  assert.ok((await adapter.checkQR(id, 'owner')).resumeForMs > 0);
  active.credentialExpiresAt = Date.now() - 1;
  assert.equal((await adapter.checkQR(id, 'owner')).Success, false);
  assert.equal(adapter.getWxSessionInfo(id, 'owner'), null);
  assert.equal(count, 2);
});

test('二维码页面及图像临时失败各补读一次，复用原超时，不采用半截响应中的 Cookie', async () => {
  const signals = [];
  const cookies = [];
  const { service } = fixture(async (url, init) => {
    signals.push(init.signal);
    cookies.push(init.headers.get('cookie'));
    if (signals.length === 1) throw networkError('EAI_AGAIN');
    if (signals.length === 2) return new Response('/connect/qrcode/fixture"', { headers: { 'set-cookie': 'scan=prior' } });
    if (signals.length === 3) return interrupted(200);
    return new Response('image');
  });
  const result = await service.requestQrImage('b'.repeat(32));
  assert.equal(result.qr.toString(), 'image');
  assert.deepEqual(cookies, [null, null, 'scan=prior', 'scan=prior']);
  assert.equal(signals[0], signals[1]);
  assert.equal(signals[2], signals[3]);
});

test('二维码不重试 HTTP 拒绝、证书错误和未知错误，轮询与续期均不自动重放', async () => {
  for (const [kind, expected] of [['ECONNRESET', 2], ['CERT_HAS_EXPIRED', 1], ['unknown', 1], ['403', 1]]) {
    let count = 0;
    const { service } = fixture(async () => {
      count++;
      if (kind === '403') return interrupted(403);
      throw networkError(kind);
    });
    await assert.rejects(service.requestQrImage('b'.repeat(32)), err =>
      !err.message.includes('private-') && (kind !== '403' || /HTTP 403/.test(err.message)));
    assert.equal(count, expected);
    if (kind !== 'ECONNRESET') continue;
    await assert.rejects(service.poll({ uuid: 'id', cookies: new Map() }), err => !err.message.includes('private-'));
    await assert.rejects(service.refreshLoginBuffer({ openid: 'id', refreshtoken: 'old', cookies: new Map() }),
      err => err.wxStage === 'refresh_token' && !err.message.includes('private-'));
    assert.equal(count, expected + 2);
  }
});

test('扫码兑换拒绝后直接调用 confirm 也不能重放，超大拒绝正文不作为诊断', async () => {
  let calls = 0;
  const { service } = fixture(async () => {
    calls++;
    if (calls === 1) return new Response(null, { status: 302, headers: [['set-cookie', 'openid=a'], ['set-cookie', 'accesstoken=b']] });
    return interrupted(403);
  });
  const active = session();
  await assert.rejects(service.confirm(active), { wxStage: 'login_buffer', httpStatus: 403 });
  await assert.rejects(service.confirm(active));
  assert.equal(calls, 2);
  assert.equal(active.cookies.size, 0);
  const large = fixture(async () => Response.json({ code: -107, other: 'x'.repeat(4096) }, { status: 403 }));
  await assert.rejects(large.service.confirm(session()), err =>
    err.wxStage === 'oauth_callback' && err.httpStatus === 403 && err.upstreamCode === undefined);
});

test('二维码跨站跳转和重定向后的断流不触发额外请求', async () => {
  for (const [location, expected] of [['//other.invalid/image', 1], ['/image', 2]]) {
    let calls = 0;
    const { service } = fixture(async () => {
      if (++calls === 1) return new Response(null, { status: 302, headers: { location } });
      throw networkError();
    });
    await assert.rejects(service.requestQrImage('b'.repeat(32)));
    assert.equal(calls, expected);
  }
});

for (const stage of ['oauth_callback', 'login_buffer']) {
  test('取消扫码后 ' + stage + ' 的迟到应答不能再发请求或恢复已销毁的凭据', async () => {
    const active = session();
    let arrive, release;
    const started = new Promise(resolve => { arrive = resolve; });
    const response = new Promise(resolve => { release = resolve; });
    const calls = [];
    const { adapter } = fixture(async url => {
      const callback = new URL(url).pathname.endsWith('/pcyyb_oauth');
      const step = callback ? 'oauth_callback' : 'login_buffer';
      calls.push(step);
      if (step === stage) {
        arrive();
        await response;
      }
      return callback ? interrupted(302) : bufferOk();
    }, () => active);
    const id = (await adapter.getQRCode('owner')).Data.Uuid;
    const result = adapter.checkQR(id, 'owner');
    await started;
    assert.equal(adapter.cancelWxSession(id, 'owner'), true);
    release();
    assert.equal((await result).Success, false);
    assert.deepEqual(calls, stage === 'oauth_callback' ? ['oauth_callback'] : ['oauth_callback', 'login_buffer']);
    assert.equal(active.cookies.size, 0);
    assert.equal(active.loginBuffer, undefined);
    assert.equal(active.accesstoken, undefined);
    assert.equal(adapter.getWxSessionInfo(id, 'owner'), null);
  });
}

test('轮询 HTTP 403 只请求一次，与手机取消和临时故障区分', async () => {
  for (const kind of ['denied', 'cancel', 'retry']) {
    let calls = 0;
    const { adapter, incidents } = fixture(async () => {
      calls++;
      if (kind === 'denied') return interrupted(403);
      if (kind === 'cancel') return new Response('window.wx_errcode=403;');
      return calls === 1 ? new Response(null, { status: 503 }) : new Response('window.wx_errcode=408;');
    }, () => ({ uuid: 'fixture', cookies: new Map() }));
    const id = (await adapter.getQRCode('owner')).Data.Uuid;
    const first = await adapter.checkQR(id, 'owner');
    const next = await adapter.checkQR(id, 'owner');
    assert.equal(first.Success, false);
    assert.equal(next.Success, kind === 'retry');
    assert.equal(calls, kind === 'retry' ? 2 : 1);
    assert.equal(incidents.length, 0, '轮询不计为授权回调、续期或凭据兑换失败');
    if (kind === 'denied') {
      assert.equal(first.definitive, true);
      assert.equal(first.wxStage, 'qr_poll');
      assert.equal(first.httpStatus, 403);
      assert.match(first.Message, /HTTP 403/);
    } else if (kind === 'cancel') {
      assert.match(first.Message, /用户取消/);
      assert.equal(first.httpStatus, undefined);
    } else {
      assert.equal(first.definitive, false);
      adapter.cancelWxSession(id, 'owner');
    }
  }
});

for (const stage of ['refresh_token', 'login_buffer']) {
  test(stage + ' 收到同站跳转不得再次发送凭据，保留失败阶段', async () => {
    for (const status of [302, 307, 308]) {
      let attempts = 0;
      const { service } = fixture(async url => {
        if (new URL(url).pathname.endsWith('/pcyyb_oauth')) return interrupted(302);
        attempts++;
        if (attempts > 1) return new Response(null, { status: 403 });
        return new Response(null, { status, headers: { location: '/another', 'set-cookie': 'ignored=value' } });
      });
      const active = session();
      const refresh = { openid: 'id', refreshtoken: 'prior', cookies: new Map() };
      const action = stage === 'login_buffer' ? service.confirm(active) : service.refreshLoginBuffer(refresh);
      await assert.rejects(action, { wxStage: stage, httpStatus: status });
      assert.equal(attempts, 1);
      assert.equal(refresh.refreshtoken, 'prior');
      assert.equal(refresh.cookies.size, 0);
      assert.equal(active.cookies.has('ignored'), false);
    }
  });
}

test('二维码仍允许同站 GET 跳转，错误地址不暴露上游原文', async () => {
  for (const invalid of [false, true]) {
    let attempts = 0;
    const { service } = fixture(async () => {
      if (++attempts === 1) return new Response(null, { status: 302,
        headers: { location: invalid ? '//[fixture-invalid]' : '/another' } });
      if (attempts === 2) return new Response('/connect/qrcode/fixture"');
      return new Response('image');
    });
    const action = service.requestQrImage('c'.repeat(32));
    if (invalid) {
      await assert.rejects(action, e => e.wxStage === 'qr_page' && !e.message.includes('fixture-invalid'));
      assert.equal(attempts, 1);
    } else {
      assert.equal((await action).qr.toString(), 'image');
      assert.equal(attempts, 3);
    }
  }
});

test('兑换中途销毁扫码会话，迟到的登录缓冲不能写回', async () => {
  const active = session();
  const { service } = fixture(async url => {
    if (new URL(url).pathname.endsWith('/pcyyb_oauth')) return interrupted(302);
    service.destroy(active);
    const response = bufferOk();
    response.headers.append('set-cookie', 'accesstoken=late');
    return response;
  });
  await assert.rejects(service.confirm(active));
  assert.equal(active.openid, undefined);
  assert.equal(active.loginBuffer, undefined);
  assert.equal(active.refreshtoken, undefined);
  assert.equal(active.cookies.size, 0);
});

function connectError(...codes) {
  const attempts = codes.map(code => Object.assign(new Error('simulated address'), { code }));
  return Object.assign(new AggregateError(attempts, 'multiple addresses'), { code: codes[0] });
}

test('扫码注册首次建连中断可恢复，迟到的旧连接事件不能启动或停止新会话', async () => {
  const sockets = [];
  const pings = [];
  const pending = registerQrSession({
    connect() {
      const socket = new EventEmitter();
      socket.terminate = () => { socket.readyState = 3; socket.emit('close'); };
      socket.ping = () => pings.push(socket);
      sockets.push(socket);
      return socket;
    },
  });
  const result = pending.catch(error => error);
  sockets[0].emit('error', connectError('ENETUNREACH', 'ETIMEDOUT'));
  assert.equal(sockets.length, 2);
  const [old, current] = sockets;
  assert.equal(old.readyState, 3);
  old.emit('open');
  old.emit('pong');
  old.emit('error', networkError());
  old.emit('close');
  assert.equal(pings.length, 0);
  current.readyState = 1;
  current.emit('open');
  current.emit('pong');
  const registration = await result;
  try {
    assert.equal(registration.active(), true);
    const checked = registration.check();
    current.emit('pong');
    await checked;
    assert.deepEqual(pings, [current, current]);
  } finally {
    registration.release();
  }
  assert.equal(current.readyState, 3);
});

test('已发注册、连接被拒或两次建连中断时均停止扫码，不重发注册', async () => {
  for (const mode of ['sent', 'refused', 'exhausted']) {
    let count = 0;
    let pings = 0;
    const connect = () => {
      count++;
      const socket = new EventEmitter();
      socket.terminate = () => socket.emit('close');
      socket.ping = () => pings++;
      queueMicrotask(() => {
        if (mode === 'sent') socket.emit('open');
        socket.emit('error', mode === 'refused' ? connectError('ETIMEDOUT', 'ECONNREFUSED') : networkError());
      });
      return socket;
    };
    await assert.rejects(registerQrSession({ connect }), { wxStage: 'qr_registration' });
    assert.equal(pings, Number(mode === 'sent'));
    assert.equal(count, mode === 'exhausted' ? 2 : 1);
  }
});

test('多地址扫码查询按阶段限次补读，遇到混合拒绝、轮询、回调或续期时不自动重放', async () => {
  const transient = new TypeError('fetch failed', { cause: connectError('ENETUNREACH', 'ETIMEDOUT') });
  let reads = 0;
  const retry = fixture(async () => {
    if (++reads === 1) throw transient;
    if (reads === 2) return new Response('/connect/qrcode/fixture"');
    if (reads === 3) throw networkError('UND_ERR_HEADERS_TIMEOUT');
    return new Response('image');
  });
  assert.equal((await retry.service.requestQrImage('a'.repeat(32))).qr.toString(), 'image');
  assert.equal(reads, 4);
  let attempts = 0;
  const denied = fixture(async () => {
    attempts++;
    throw new TypeError('fetch failed', { cause: connectError('ETIMEDOUT', 'CERT_HAS_EXPIRED') });
  });
  await assert.rejects(denied.service.requestQrImage('a'.repeat(32)), { wxStage: 'qr_page' });
  assert.equal(attempts, 1);
  const { service } = fixture(async () => { attempts++; throw transient; });
  await assert.rejects(service.poll({ uuid: 'id', cookies: new Map() }), { wxStage: 'qr_poll' });
  await assert.rejects(service.confirm(session()), { wxStage: 'oauth_callback' });
  await assert.rejects(service.refreshLoginBuffer({ openid: 'id', refreshtoken: 'fixture', cookies: new Map() }),
    { wxStage: 'refresh_token' });
  assert.equal(attempts, 4);
});

test('扫码注册补连后仍受原超时限制，失效连接的迟到通知不会再发送注册', async () => {
  const sockets = [];
  let pings = 0;
  const pending = registerQrSession({
    timeoutMs: 10,
    connect() {
      const socket = new EventEmitter();
      socket.terminate = () => { socket.readyState = 3; socket.emit('close'); };
      socket.ping = () => pings++;
      sockets.push(socket);
      return socket;
    },
  });
  sockets[0].emit('error', networkError('ECONNRESET'));
  await assert.rejects(pending, { wxStage: 'qr_registration' });
  assert.equal(sockets.length, 2);
  for (const socket of sockets) {
    assert.equal(socket.readyState, 3);
    socket.emit('open');
    socket.emit('pong');
    socket.emit('error', networkError());
  }
  assert.equal(pings, 0);
});

test('扫码缓冲只提供人工继续，地址排序不影响判断，混合正文错误不允许继续', async () => {
  const unreachable = ['ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL'];
  for (const other of [...unreachable, 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
    'ERR_STREAM_PREMATURE_CLOSE', 'ECONNREFUSED', 'CERT_HAS_EXPIRED', 'ABORT_ERR']) {
    for (const order of [[other, 'ETIMEDOUT'], ['ETIMEDOUT', other]]) {
      let calls = 0;
      const { adapter } = fixture(async () => {
        if (++calls === 1) return interrupted(302);
        if (calls === 2) throw new TypeError('fetch failed', { cause: connectError(...order) });
        return bufferOk();
      });
      const id = (await adapter.getQRCode('owner')).Data.Uuid;
      const first = await adapter.checkQR(id, 'owner');
      const manual = unreachable.includes(other);
      assert.equal(first.Success, false);
      assert.equal(Boolean(first.resumeForMs), manual);
      assert.equal(first.definitive, !manual);
      assert.equal(calls, 2);
      assert.equal((await adapter.checkQR(id, 'owner')).Success, manual);
      assert.equal(calls, manual ? 3 : 2);
      adapter.cancelWxSession(id, 'owner');
    }
  }
});
