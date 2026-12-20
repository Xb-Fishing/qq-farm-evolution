'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { once } = require('node:events');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offline-delivery-'));
process.env.FARM_DATA_DIR = dir;
process.env.NO_PROXY = '127.0.0.1';
const store = require('../src/models/store');
const { sendPushooMessage } = require('../src/services/push');
const { registerAdminSettingsRoutes } = require('../src/controllers/admin-settings-routes');
const { createReloginReminderService } = require('../src/runtime/relogin-reminder');

const inbox = [];
const token = randomUUID();
const title = '离线提醒';
const content = '测试 & 中文 [CQ:at,qq=all]';
let origin;
const receiver = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  let payload;
  try { payload = JSON.parse(raw); } catch { payload = {}; }
  const url = new URL(req.url, origin);
  inbox.push({ url, payload, auth: req.headers.authorization, method: req.method });
  const outcome = url.searchParams.get('outcome');
  res.setHeader('content-type', 'application/json');
  if (outcome === 'redirect') {
    res.writeHead(307, { Location: `${origin  }/other` });
  }
  if (outcome === 'forbidden') res.statusCode = 403;
  res.end(JSON.stringify({
    failed: { status: 'failed', retcode: 100, message: token, code: 0 },
    missing: { code: 0, message: token },
    error: { retcode: 321, message: `ok ${  token}` },
    invalid: { status: 'failed', retcode: 0, message: token },
    conflict: { success: false, retcode: 0 },
  }[outcome] || { status: 'ok', retcode: 0, data: { message_id: 1 } }));
});

test.before(async () => {
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  const { address, port } = receiver.address();
  origin = require('node:url').format({ protocol: 'http', hostname: address, port });
});
test.after(() => {
  receiver.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Go-cqhttp sends the recipient and plain text to the configured endpoint with separate credentials', async () => {
  const before = inbox.length;
  const response = await sendPushooMessage({
    channel: 'gocqhttp', endpoint: `${origin  }/bot`, goCqHttpBotQq: '12345', token, title, content,
  });
  assert.equal(response.ok, true);
  assert.equal(inbox.length, before + 1);
  const { url, payload, auth, method } = inbox.at(-1);
  assert.equal(method, 'POST');
  assert.equal(url.pathname, '/bot/send_private_msg');
  assert.equal(url.search, '');
  assert.equal(auth, `Bearer ${  token}`);
  assert.deepEqual(payload, { user_id: 12345, message: `${title  }\n${  content}`, auto_escape: true });
});

test('Webhook with a QQ action replaces URL placeholders and accepts the Token field', async () => {
  const endpoint = `${origin  }/send_private_msg?user_id=12345&message=old&tenant=abc`;
  const result = await sendPushooMessage({ channel: 'webhook', endpoint, token, title, content });
  assert.equal(result.ok, true);
  const sent = inbox.at(-1);
  assert.equal(sent.auth, `Bearer ${  token}`);
  assert.equal(sent.url.search, '?tenant=abc');
  assert.deepEqual(sent.payload, { user_id: 12345, message: `${title  }\n${  content}`, auto_escape: true });
});

test('QQ group, private and generic actions accept legacy URLs, explicit recipients and optional credentials', async () => {
  const query = new URLSearchParams({ group_id: '321', access_token: token });
  for (const config of [
    { channel: 'onebot', token: `${origin  }/gateway/send_group_msg?${  query}` },
    { channel: 'gocqhttp', token: `${origin  }/send_group_msg?${  query}` },
    { channel: 'webhook', endpoint: `${origin  }/send_group_msg?${  query}` },
    { channel: 'gocqhttp', endpoint: origin, goCqHttpBotQq: 'group_id=321', token },
    { channel: 'onebot', endpoint: `${origin  }/send_msg/`, goCqHttpBotQq: '321', goCqHttpTarget: 'group', token },
  ]) {
    const result = await sendPushooMessage({ ...config, title, content });
    assert.equal(result.ok, true);
    const { url, payload, auth } = inbox.at(-1);
    assert.equal(url.search, '');
    assert.equal(auth, `Bearer ${  token}`);
    assert.equal(payload.group_id, 321);
    assert.equal(payload.user_id, undefined);
    assert.equal(payload.message, `${title  }\n${  content}`);
    if (url.pathname.endsWith('/send_msg/')) assert.equal(payload.message_type, 'group');
    else assert.match(url.pathname, /\/send_group_msg$/);
  }
  assert.equal((await sendPushooMessage({ channel: 'onebot', endpoint: origin,
    goCqHttpBotQq: 'user_id=99', title, content })).ok, true);
  assert.equal(inbox.at(-1).auth, undefined);
  assert.equal(inbox.at(-1).payload.user_id, 99);
});

test('custom Webhook keeps its JSON format and only uses Bearer when selected', async () => {
  for (const mode of ['body', 'bearer']) {
    const result = await sendPushooMessage({ channel: 'webhook', endpoint: `${origin  }/events?a=b`,
      webhookTokenMode: mode, title, content, token });
    assert.equal(result.ok, true);
    const { url, payload, auth } = inbox.at(-1);
    assert.equal(url.search, '?a=b');
    assert.deepEqual(payload, mode === 'body' ? { title, content, token } : { title, content });
    assert.equal(auth, mode === 'body' ? undefined : `Bearer ${  token}`);
  }
});

test('conflicts and incomplete QQ destinations do not send anything', async () => {
  const before = inbox.length;
  for (const config of [
    {}, { endpoint: origin }, { endpoint: origin, goCqHttpBotQq: '1e5' },
    { endpoint: `${origin  }/send_private_msg?group_id=7` },
    { endpoint: `${origin  }/send_group_msg?group_id=7&group_id=8` },
    { endpoint: `${origin  }/send_msg?user_id=7&group_id=7` },
    { endpoint: `${origin  }/send_msg?${  new URLSearchParams({ user_id: '7', access_token: randomUUID() })}` },
    { endpoint: `${origin  }/send_private_msg?user_id=7`, goCqHttpBotQq: '8' },
    { endpoint: origin, goCqHttpBotQq: '9007199254740993' },
    { endpoint: 'invalid', goCqHttpBotQq: '321' },
  ]) {
    const result = await sendPushooMessage({ channel: 'gocqhttp', token, title, content, ...config });
    assert.equal(result.ok, false);
    assert.equal(JSON.stringify(result).includes(token), false);
  }
  assert.equal(inbox.length, before);
});

test('reject failed HTTP and OneBot responses, no redirect, no retry or raw reply', async () => {
  for (const outcome of ['redirect', 'forbidden', 'error', 'failed', 'missing', 'invalid', 'conflict']) {
    const before = inbox.length;
    const endpoint = `${origin  }/send_private_msg?user_id=321&outcome=${  outcome}`;
    const result = await sendPushooMessage({ channel: 'webhook', endpoint, token, title, content });
    assert.equal(result.ok, false, outcome);
    assert.equal(inbox.length, before + 1);
    assert.equal(JSON.stringify(result).includes(token), false);
    assert.equal(JSON.stringify(result).includes(origin), false);
  }
});

const routes = new Map();
const app = Object.fromEntries(['get', 'post', 'put', 'delete'].map(method => [
  method, (url, handler) => routes.set(`${method  } ${  url}`, handler),
]));
registerAdminSettingsRoutes({
  app, store, logger: { warn() {} },
  getAccountIdFromRequest: req => req.id,
  canAccessAccount: (req, id) => req.currentUser?.role === 'admin' ||
    store.getAccounts().accounts.some(item => item.id === id && item.username === req.currentUser?.username),
  requireDangerConfirmation: (req, res) => {
    if (req.body.confirmed === true) return true;
    res.status(400).json({ ok: false });
    return false;
  },
});

async function request(id, body, { username = 'owner', role = 'user', send = false } = {}) {
  const method = body ? `post /api/settings/offline-reminder${  send ? '/test' : ''}` : 'get /api/settings';
  const res = { code: 200, status(code) { this.code = code; return this; }, json(value) { this.value = value; } };
  await routes.get(method)({ id, body, currentUser: username && { username, role } }, res);
  return { status: res.code, ...res.value };
}

test('actual save, test and offline trigger share routing; user defaults and deletion timing stay separate', async () => {
  store.addOrUpdateAccount({ username: 'owner', name: 'one' });
  store.addOrUpdateAccount({ username: 'owner', name: 'two' });
  store.addOrUpdateAccount({ username: 'other', name: 'third' });
  const common = { channel: 'webhook', endpoint: `${origin  }/custom`, token, title, msg: content };
  const personal = { channel: 'gocqhttp', endpoint: `${origin  }/qq`, goCqHttpBotQq: 'group_id=12345',
    token, title, msg: content, scope: 'account', accountId: '1', offlineDeleteSec: 5 };
  assert.equal((await request('1', { ...common, offlineDeleteSec: 90 })).status, 400);
  assert.equal((await request('1', { ...common, offlineDeleteSec: '90bad' })).status, 400);
  assert.equal((await request('1', common)).ok, true);
  const saved = await request('1', personal);
  assert.equal(saved.ok, true);
  assert.equal(saved.data.offlineDeleteSec, 0);
  assert.equal(saved.data.goCqHttpBotQq, '12345');
  const read = (await request('1')).data;
  assert.equal(read.offlineReminder.endpoint, common.endpoint);
  assert.equal(read.offlineAccountId, '1');
  assert.equal(read.offlineAccountReminder.endpoint, `${origin  }/qq`);
  assert.equal((await request('2')).data.offlineAccountReminder, null);
  assert.equal(JSON.stringify(store.getConfigSnapshot('1')).includes(token), false);
  assert.equal(JSON.stringify(store.getUserDefaultAccountPlan('owner')).includes(token), false);

  const before = inbox.length;
  const probe = await request('1', { scope: 'account', accountId: '1' }, { send: true });
  assert.equal(probe.ok, true);
  assert.equal(JSON.stringify(probe).includes(token), false);
  assert.match(inbox.at(-1).payload.message, /测试/);
  const logs = [];
  const runtime = createReloginReminderService({
    store, getAccounts: store.getAccounts, sendPushooMessage, log: (...args) => logs.push(args),
  });
  assert.equal(runtime.getOfflineAutoDeleteMs('owner'), Infinity);
  await runtime.triggerOfflineReminder({ accountId: '1', accountName: 'one', reason: 'offline', offlineMs: 61000 });
  await runtime.triggerOfflineReminder({ accountId: '2', accountName: 'two', reason: 'offline' });
  await runtime.triggerOfflineReminder({ accountId: '1', username: 'other', reason: 'offline' });
  assert.equal(inbox.length, before + 3);
  for (const sent of inbox.slice(before, before + 2)) {
    assert.equal(sent.url.pathname, '/qq/send_group_msg');
    assert.equal(sent.payload.group_id, 12345);
    assert.equal(sent.auth, `Bearer ${  token}`);
  }
  assert.match(inbox.at(-2).payload.message, /one[\s\S]*离线时长: 1/);
  assert.equal(inbox.at(-1).url.pathname, '/custom');
  assert.equal(inbox.at(-1).payload.token, token);
  assert.equal(JSON.stringify(logs).includes(token), false);

  const moduleId = require.resolve('../src/models/store');
  delete require.cache[moduleId];
  const restored = require(moduleId);
  assert.equal(restored.getOfflineReminder('owner', '1').goCqHttpTarget, 'group');
  assert.equal(restored.getOfflineReminder('owner', '2').endpoint, common.endpoint);
  assert.equal(restored.getAccountOfflineReminder('other', '1'), null);

  assert.equal((await request('1', { scope: 'inherit', accountId: '1' })).ok, true);
  assert.equal((await request('1')).data.offlineAccountReminder, null);
  assert.equal(store.getOfflineReminder('owner', '1').endpoint, common.endpoint);
  assert.equal((await request('1', personal)).ok, true);
});

test('mismatched, foreign, missing and unauthenticated account requests never send, overwrite or reveal a recipient', async () => {
  const before = inbox.length;
  const config = { channel: 'gocqhttp', endpoint: origin, goCqHttpBotQq: '123', scope: 'account' };
  for (const send of [false, true]) {
    assert.equal((await request('1', { ...config, accountId: '2' }, { send })).status, 409);
    assert.equal((await request('3', config, { send })).status, 403);
    assert.equal((await request('3', config, { role: 'admin', send })).status, 403);
    assert.equal((await request('', config, { send })).status, 403);
    assert.equal((await request('1', config, { send, username: '' })).status, 401);
    assert.equal((await request('1', { ...config, scope: 'unknown' }, { send })).status, 400);
  }
  const other = await request('1', null, { username: 'other', role: 'admin' });
  assert.equal(other.data.offlineAccountId, '');
  assert.equal(other.data.offlineAccountReminder, null);
  assert.equal(JSON.stringify(other).includes(token), false);
  assert.equal(inbox.length, before);
  assert.equal(store.getOfflineReminder('owner', '1').goCqHttpBotQq, '12345');
});

test('changing ownership, removing a game account and deleting the user clear the associated credentials', () => {
  store.addOrUpdateAccount({ id: '1', username: 'other' });
  assert.equal(store.getAccountOfflineReminder('owner', '1'), null);
  assert.equal(store.getAccountOfflineReminder('other', '1'), null);
  store.setAccountOfflineReminder({ channel: 'webhook', endpoint: origin, token }, 'other', '1');
  store.deleteAccount('1');
  assert.equal(store.getAccountOfflineReminder('other', '1'), null);
  store.setAccountOfflineReminder({ channel: 'webhook', endpoint: origin, token }, 'owner', '2');
  store.deleteUserOfflineReminder('owner');
  assert.equal(store.getAccountOfflineReminder('owner', '2'), null);
  assert.equal(store.getOfflineReminder('owner').token, '');
});
