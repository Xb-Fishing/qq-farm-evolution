'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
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
