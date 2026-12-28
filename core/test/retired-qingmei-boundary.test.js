'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { format: formatUrl } = require('node:url');
const express = require('express');
const { registerAdminGameUpdateRoutes } = require('../src/controllers/admin-game-update-routes');

const retiredRoutes = [
  ['GET', ''],
  ['GET', '/progress'],
  ['POST', '/policy'],
  ['POST', '/daily-seed/claim'],
  ['POST', '/brew/start'],
  ['POST', '/brew/continue'],
  ['POST', '/brew/settle'],
];

test('old in-season requests receive 410 after account authorization with zero provider access', async t => {
  let now = Date.parse('2026-12-22T12:00:00+08:00');
  t.mock.method(Date, 'now', () => now);
  const app = express();
  app.use(express.json());
  let connected = true;
  const calls = [];
  const snapshot = { boxes: { 1: { ok: true, total: 1, claimable: 1 } } };
  const provider = new Proxy({
    getStatus: () => ({ connection: { connected } }),
    getGamePanelReadScope: () => 'fixture-session',
    getEmailSnapshot: () => snapshot,
    getPetTravel: () => ({ fixture: 'travel' }),
  }, {
    get(target, key) {
      calls.push(key);
      return target[key] || (() => assert.fail('unexpected provider request ' + key));
    },
  });
  registerAdminGameUpdateRoutes({
    app, provider,
    getAccountIdFromRequest: req => req.get('x-account-id'),
    canAccessAccount: (req, id) => id === 'fixture-farm',
    sendProviderError: (res, error) => res.status(500).json({ fixtureError: String(error) }),
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  async function call(method, path, account = 'fixture-farm') {
    const endpoint = formatUrl({ protocol: 'http:', hostname: '127.0.0.1', port: server.address().port,
      pathname: `/api/activity/${path}` });
    const response = await fetch(endpoint, {
      method,
      headers: { ...(account && { 'x-account-id': account }), 'content-type': 'application/json' },
      ...(method === 'POST' && { body: JSON.stringify({ confirm: true }) }),
    });
    return { status: response.status, body: await response.json() };
  }
  for (const [method, suffix] of retiredRoutes) {
    const endpoint = 'qingmei' + suffix;
    assert.equal((await call(method, endpoint, null)).status, 400, endpoint);
    assert.equal((await call(method, endpoint, 'other-farm')).status, 403, endpoint);
    for (const online of [true, false]) {
      connected = online;
      assert.deepEqual(await call(method, endpoint), {
        status: 410, body: { ok: false, error: '琼酿活动已结束，未结算奖励请查看游戏邮箱' },
      }, endpoint);
    }
    assert.deepEqual(calls, [], endpoint);
  }
  now = Date.parse('2026-12-28T12:00:00+08:00');
  assert.equal((await call('GET', 'qingmei')).status, 410);
  assert.deepEqual(calls, []);
  connected = true;
  assert.deepEqual(await call('GET', 'emails'), { status: 200, body: { ok: true, snapshot } });
  assert.deepEqual(await call('GET', 'pet-travel'), { status: 200, body: { ok: true, data: { fixture: 'travel' } } });
  assert.ok(calls.includes('getEmailSnapshot'));
  assert.ok(calls.includes('getPetTravel'));
});
