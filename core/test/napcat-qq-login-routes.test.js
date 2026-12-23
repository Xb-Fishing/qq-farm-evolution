'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { registerAdminNapcatLoginRoutes } = require('../src/controllers/admin-napcat-login-routes');

function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }

async function fixture(t) {
  const sessions = new Map([
    ['admin-a', { username: 'admin', role: 'admin' }],
    ['user-a', { username: 'user', role: 'user' }],
  ]);
  const config = {
    enabled: true,
    napcatBase: 'http://10.0.0.2:2367', napcatToken: 'napcat-secret',
    packetBase: 'http://10.0.0.2:2369', packetToken: 'packet-secret',
    packetCmd: 'LightAppSvc.mini_program_auth.GetCode', packetData: '0803',
  };
  const calls = [];
  let createImpl = async () => ({ taskId: 'task-1', status: 'waiting_scan', qrImage: 'data:image/png;base64,AAAA', expiresAt: Date.now() + 100000 });
  const manager = {
    create: owner => { calls.push(['create', owner]); return createImpl(owner); },
    status: async (owner, id) => { calls.push(['status', owner, id]); return { taskId: id, status: 'waiting_scan', qrImage: '', expiresAt: Date.now() + 100000 }; },
    code: async (owner, id) => { calls.push(['code', owner, id]); return { code: 'fixture-code', nickname: '' }; },
    cancel: async (owner, id) => { calls.push(['cancel', owner, id]); return { cancelled: true }; },
  };
  const store = { getNapcatLoginConfig: () => ({ ...config }), setNapcatLoginConfig: next => { Object.assign(config, next); return { ...config }; } };
  const app = express(); app.use(express.json());
  const requireAdminToken = (req, res, next) => {
    req.currentUser = null; req.adminToken = '';
    const token = req.headers['x-admin-token'];
    if (!sessions.has(token)) return res.status(401).json({ ok: false });
    req.currentUser = { ...sessions.get(token) }; req.adminToken = token; next();
  };
  app.use(requireAdminToken);
  registerAdminNapcatLoginRoutes({ app, requireAdminToken, store, manager });
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const send = (path, { body, method = 'POST', token = 'admin-a' } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, path, method,
      headers: { 'content-type': 'application/json', 'x-admin-token': token } }, response => {
      let text = ''; response.on('data', bytes => { text += bytes; }); response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(text) }));
    });
    req.on('error', reject); req.end(method === 'GET' ? undefined : JSON.stringify(body ?? {}));
  });
  return { send, calls, sessions, config, setCreate: fn => { createImpl = fn; } };
}

test('NapCat 配置接口按管理员权限返回和保存', async t => {
  const h = await fixture(t);
  const userConfig = await h.send('/api/qq-login/napcat/config', { method: 'GET', token: 'user-a' });
  assert.equal(userConfig.status, 200);
  assert.deepEqual(userConfig.body.data, { enabled: true, adminOnly: true });
  assert.doesNotMatch(JSON.stringify(userConfig.body), /secret/);
  const adminConfig = await h.send('/api/qq-login/napcat/config', { method: 'GET' });
  assert.equal(adminConfig.body.data.config.napcatToken, 'napcat-secret');
  assert.equal(adminConfig.body.data.config.packetCmd, undefined);
  assert.equal((await h.send('/api/qq-login/napcat/config', { token: 'user-a', body: { napcatBase: 'http://x' } })).status, 403);
  assert.equal((await h.send('/api/qq-login/napcat/config', { body: { napcatBase: 'ftp://bad', packetBase: 'http://x' } })).status, 400);
  const saved = await h.send('/api/qq-login/napcat/config', {
    body: {
      enabled: false,
      napcatBase: 'http://10.0.0.3:2367/', napcatToken: '', packetBase: 'http://10.0.0.3:2369', packetToken: 'next',
    },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.data.config.napcatBase, 'http://10.0.0.3:2367');
  assert.equal(saved.body.data.config.napcatToken, 'napcat-secret');
  assert.equal(saved.body.data.config.packetToken, 'next');
  assert.equal(saved.body.data.config.enabled, false);
  assert.equal(saved.body.data.enabled, false);
  assert.equal(saved.body.data.config.httpApiEnabled, undefined);
});

test('NapCat 扫码任务接口限制请求体与会话，并在会话替换时取消新任务', async t => {
  const h = await fixture(t);
  assert.equal((await h.send('/api/qq-login/napcat/create', { body: { endpoint: 'x' } })).status, 400);
  assert.equal((await h.send('/api/qq-login/napcat/create', { body: [] })).status, 400);
  assert.equal(h.calls.length, 0);
  const created = await h.send('/api/qq-login/napcat/create');
  assert.equal(created.body.data.taskId, 'task-1');
  const status = await h.send('/api/qq-login/napcat/status', { body: { taskId: 'task-1' }, token: 'user-a' });
  assert.equal(status.body.ok, true);
  const pending = deferred();
  const ready = deferred();
  h.setCreate(() => { ready.resolve(); return pending.promise; });
  const work = h.send('/api/qq-login/napcat/create');
  await ready.promise;
  h.sessions.set('admin-a', { username: 'replacement', role: 'admin' });
  pending.resolve({ taskId: 'late-task', status: 'waiting_scan', qrImage: 'data:image/png;base64,AAAA', expiresAt: Date.now() + 100000 });
  const response = await work;
  assert.equal(response.status, 401);
  assert.ok(h.calls.some(call => call[0] === 'cancel' && call[2] === 'late-task'));
  assert.doesNotMatch(JSON.stringify(response.body), /late-task/);
});