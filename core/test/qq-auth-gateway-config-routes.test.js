'use strict';
const fixtureOrigin = (host = 'login.example', protocol = 'https:') => `${protocol}//${host}`;
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { registerAdminQqLoginRoutes } = require('../src/controllers/admin-qq-login-routes');

test('授权网关配置接口仅管理员可读写并保存到配置存储', async t => {
  const users = new Map([
    ['admin-token', { username: 'admin', role: 'admin' }],
    ['user-token', { username: 'user', role: 'user' }],
  ]);
  const saved = { enabled: false, endpoint: '', signature: '' };
  const store = {
    getQqAuthGatewayConfig: () => ({ ...saved }),
    setQqAuthGatewayConfig: (next) => {
      Object.assign(saved, next);
      return { ...saved };
    },
  };
  const manager = {
    config: () => ({ enabled: saved.enabled === true && !!saved.endpoint && !!saved.signature }),
  };
  const app = express();
  app.use(express.json());
  const requireAdminToken = (req, res, next) => {
    const user = users.get(req.headers['x-admin-token']);
    if (!user) return res.status(401).json({ ok: false });
    req.currentUser = { ...user };
    req.adminToken = req.headers['x-admin-token'];
    next();
  };
  registerAdminQqLoginRoutes({ app, requireAdminToken, manager, store });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const send = (method, body, token) => new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1',
      port: server.address().port,
      path: '/api/qq-login/gateway/config',
      method,
      headers: { 'content-type': 'application/json', 'x-admin-token': token },
    }, (response) => {
      let text = '';
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(text) }));
    });
    request.on('error', reject);
    request.end(method === 'GET' ? undefined : JSON.stringify(body ?? {}));
  });

  const userGet = await send('GET', undefined, 'user-token');
  assert.equal(userGet.status, 200);
  assert.deepEqual(userGet.body.data, { enabled: false, adminOnly: true });
  assert.equal((await send('POST', { enabled: true }, 'user-token')).status, 403);
  const adminGet = await send('GET', undefined, 'admin-token');
  assert.equal(adminGet.body.data.config.endpoint, '');
  const invalid = await send('POST', {
    enabled: true,
    endpoint: fixtureOrigin('auth.example', 'http:'),
    signature: 'SyntheticGatewaySignature0123456789',
  }, 'admin-token');
  assert.equal(invalid.status, 400);
  const valid = await send('POST', {
    enabled: true,
    endpoint: fixtureOrigin('auth.example', 'https:'),
    signature: 'SyntheticGatewaySignature0123456789',
  }, 'admin-token');
  assert.equal(valid.status, 200);
  assert.equal(valid.body.data.enabled, true);
  assert.equal(valid.body.data.config.endpoint, fixtureOrigin('auth.example', 'https:'));
  assert.equal(valid.body.data.config.signature, undefined);
  assert.equal((await send('GET', undefined, 'admin-token')).body.data.config.signature, undefined);
  assert.equal(saved.signature, 'SyntheticGatewaySignature0123456789');
});
