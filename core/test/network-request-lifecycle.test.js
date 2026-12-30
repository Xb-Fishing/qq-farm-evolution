'use strict';
// Full production network/governor source with an isolated clock and collaborators.
// No real account, socket, disk persistence, credential or TSDK is used.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const path = require('node:path'); const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const sourceFile = path.resolve(__dirname, '../src/utils/network.js');
const governorFile = path.resolve(__dirname, '../src/services/request-governor.js');
const rawNetwork = fs.readFileSync(sourceFile, 'utf8');
const rawGovernor = fs.readFileSync(governorFile, 'utf8');
const dataRoot = '/isolated-no-io-network-fixture';
const baseNow = Date.parse('2026-10-28T00:00:00Z');
const later = () => new Promise(resolve => setImmediate(resolve));
function createHarness(name) {
  let now = baseNow; let wallOffset = 0; let pauseMs = 0; let blockedEncoding = null; let runtimeInit = null; let replyPolicy = null;
  let saleEnabled = true; let saleScope = 'both'; let dispatchPause = 0; let ownHarvestActive = false;
  const timers = new Map(); const transmissions = []; const attempts = []; const events = []; const logs = []; const sockets = [];
  const metrics = { successfulRpcReplies: 0, errorRpcReplies: 0, closeCalls: 0, terminateCalls: 0, websocketConstructions: 0 };
  class Clock extends Date { static now() { return now + wallOffset; } }
  const localProcess = { env: { FARM_DATA_DIR: dataRoot, FARM_ACCOUNT_ID: 'synthetic-heartbeat-offline', NODE_TEST_CONTEXT: 'offline-fixture' } };
  const governorModule = { exports: {} };
  vm.runInNewContext(rawGovernor, { module: governorModule, exports: governorModule.exports, Date: Clock,
    process: localProcess, Math, require: name => {
      if (name === './request-policy') return require('../src/services/request-policy');
      throw new Error(`Unexpected governor dependency: ${name}`);
    } }, { filename: governorFile });
  const governor = governorModule.exports;
  const scheduler = {
    setIntervalTask(key, delay, callback) { timers.set(key, { at: now + delay, interval: delay, callback }); },
    setTimeoutTask(key, delay, callback) { timers.set(key, { at: now + delay, interval: 0, callback }); },
    clear(key) { return timers.delete(key); }, clearAll() { timers.clear(); },
  };
  class Socket extends EventEmitter {
    static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    constructor(url, options) { super(); this.url = url; this.options = options; this.readyState = Socket.OPEN; sockets.push(this); metrics.websocketConstructions++; }
    send(bytes) {
      const frame = JSON.parse(Buffer.from(bytes).toString('utf8'));
      const row = { atMs: now - baseNow, method: frame.meta.method_name, sequence: frame.meta.client_seq, readyState: this.readyState };
      attempts.push(row);
      if (this.readyState !== Socket.OPEN) throw new Error('Synthetic socket is not OPEN');
      transmissions.push(row);
      if (replyPolicy) queueMicrotask(() => replyPolicy(frame));
    }
    close() { metrics.closeCalls++; this.readyState = Socket.CLOSING; }
    terminate() { metrics.terminateCalls++; this.readyState = Socket.CLOSED; }
  }
  const protoCalls = [];
  const record = (name, value) => { protoCalls.push({ name, value }); return value; };
  const jsonEncode = value => ({ finish: () => Buffer.from(JSON.stringify(value)) });
  // Reply stubs receive the already-parsed fixture body.
  const jsonDecode = value => (value && typeof value === 'object' ? value : JSON.parse(Buffer.from(value).toString('utf8')));
  const proto = {
    GateMessage: { create: value => value, encode: value => ({ finish: () => Buffer.from(JSON.stringify(value)) }), decode: value => JSON.parse(Buffer.from(value).toString('utf8')) },
    LoginRequest: { create: value => record('LoginRequest', value), encode: jsonEncode },
    LoginReply: { decode: jsonDecode },
    PlayerLoginRequest: { create: value => record('PlayerLoginRequest', value), encode: jsonEncode },
    PlayerLoginReply: { decode: jsonDecode },
    PlayerSceneLoginRequest: { create: value => record('PlayerSceneLoginRequest', value), encode: jsonEncode },
    PlayerSceneLoginReply: { decode: jsonDecode },
    HeartbeatRequest: { create: value => record('HeartbeatRequest', value), encode: jsonEncode },
    HeartbeatReply: { decode: () => ({}) },
  };
  const config = { heartbeatInterval: 25000, clientVersion: '1.0.0_20261023', serverUrl: 'wss://synthetic.invalid', platform: 'wx', os: 'synthetic' };
  const writeLog = (level, tag, message) => logs.push({ atMs: now - baseNow, level, tag, message });
  const cryptoWasm = { setRuntime() {}, encryptBuffer: async bytes => {
    if (blockedEncoding) await blockedEncoding.promise;
    return bytes;
  } };
  const store = {
    getWirePauseRemainMs: () => pauseMs, getDeviceProtocolForAccount: () => null,
    isAutomationOn(key, accountId) {
      assert.equal(key, 'sell');
      assert.equal(accountId, localProcess.env.FARM_ACCOUNT_ID);
      return saleEnabled;
    },
    getSellFruitScope(accountId) {
      assert.equal(accountId, localProcess.env.FARM_ACCOUNT_ID);
      return saleScope;
    },
    getPauseRemainMs(accountId) {
      assert.equal(accountId, localProcess.env.FARM_ACCOUNT_ID);
      return dispatchPause;
    },
  };
  const replacements = {
    'node:crypto': require('node:crypto'),
    '../runtime/connection-errors': require('../src/runtime/connection-errors'),
    '../runtime/client-runtime-version': require('../src/runtime/client-runtime-version'),
    '../runtime/ranch-scene-binding': require('../src/runtime/ranch-scene-binding'),
    'node:perf_hooks': { performance: { now: () => now - baseNow } }, 'node:buffer': { Buffer }, 'node:events': EventEmitter, 'node:process': localProcess, ws: Socket,
    '../config/config': { CONFIG: config }, '../services/ace-service': { AceService: class { start() {} stop() {} } },
    '../services/scheduler': { createScheduler: namespace => { assert.equal(namespace, 'network'); return scheduler; } },
    '../services/status': { updateStatusFromLogin() {}, updateStatusGold() {}, updateStatusLevel() {} },
    '../services/stats': { recordOperation() {}, recordTongQiGift() {}, getTongQiGiftCount: () => 0 },
    './proto': { types: proto }, './utils': { toLong: Number, toNum: Number, syncServerTime() {}, log: (...args) => writeLog('info', ...args), logWarn: (...args) => writeLog('warn', ...args) },
    './crypto-wasm': cryptoWasm, './gateway-token': { createGatewayToken: () => 'SYNTHETIC_ONLY' },
    './tsdk-runtime': { TsdkRuntime: class { async init() { if (runtimeInit) await runtimeInit.promise; this.ready = true; } destroy() {} } },
    '../services/request-governor': governor, '../models/store': store, '../runtime/own-quiet-wire': { install: () => ({ active: false }) },
    '../services/own-priority-scope': { isActive: () => ownHarvestActive },
  };
  const module = { exports: {} };
  const context = vm.createContext({ module, exports: module.exports, Buffer, Date: Clock, Math, Map, Set,
    process: localProcess, queueMicrotask, Uint8Array, require: name => {
      if (!Object.hasOwn(replacements, name)) throw new Error(`Unexpected network dependency: ${  name}`);
      return replacements[name];
    }, fetch: () => { throw new Error('Real network access is forbidden'); } });
  // Evaluate exact complete source. The following expressions access private state only.
  vm.runInContext(rawNetwork, context, { filename: sourceFile });
  const network = module.exports;
  const socket = new Socket(); context.fixtureSocket = socket;
  vm.runInContext('ws = fixtureSocket; userState.gid = 1; savedLoginCallback = () => {}; savedCode = "SYNTHETIC_ONLY"; startHeartbeat();', context);
  network.networkEvents.on('disconnect', detail => events.push({ atMs: now - baseNow, type: 'disconnect', code: detail.code }));
  function state() {
    return JSON.parse(vm.runInContext('JSON.stringify({lastHeartbeatResponse, heartbeatMissCount, pending: pendingCallbacks.size, active: typeof activeRequests === "undefined" ? null : activeRequests.size, connected: isConnected()})', context));
  }
  async function at(ms) {
    const target = baseNow + ms; assert.ok(target >= now, 'Monotonic simulated clock');
    while (true) {
      let earliest = null;
      for (const [key, value] of timers) if (value.at <= target && (!earliest || value.at < earliest.value.at)) earliest = { key, value };
      if (!earliest) break;
      now = earliest.value.at;
      if (earliest.value.interval) earliest.value.at += earliest.value.interval;
      else timers.delete(earliest.key);
      earliest.value.callback();
      await later();
    }
    now = target; await later();
  }
  function respond(frame, code = 0, replyBody = {}) {
    const response = { meta: { message_type: 2, client_seq: frame.meta.client_seq, error_code: code,
      service_name: frame.meta.service_name, method_name: frame.meta.method_name, error_message: code ? 'SYNTHETIC_SERVER_ERROR' : '' }, body: replyBody };
    metrics[code ? 'errorRpcReplies' : 'successfulRpcReplies']++;
    vm.runInContext('handleMessage(fixtureReply)', Object.assign(context, { fixtureReply: Buffer.from(JSON.stringify(response)) }));
  }
  async function stop() { network.stopNetwork('Synthetic fixture cleanup'); await later(); const detail = vm.runInContext('JSON.stringify({pending:[...pendingCallbacks.values()].map(v => v.methodName), timers:[...Object.keys(Object.fromEntries([]))]})', context); assert.equal(state().pending, 0, `pending ${detail}`); if (state().active !== null) assert.equal(state().active, 0, `active ${detail}`); assert.equal(timers.size, 0, `timers ${[...timers.keys()].join(',')}`); }
  return { name, network, governor, socket, config, transmissions, attempts, events, logs, metrics, state, at, respond, stop, protoCalls,
    advanceOnly(ms) { assert.ok(baseNow + ms >= now); now = baseNow + ms; }, jumpWall(ms) { wallOffset += ms; }, setEncrypt(fn) { cryptoWasm.encryptBuffer = fn; }, setPauseReader(fn) { store.getWirePauseRemainMs = fn; }, blockRuntimeInit() { let release; const promise = new Promise(resolve => { release = resolve; }); runtimeInit = { promise, release }; }, releaseRuntimeInit() { runtimeInit.release(); }, run(expression) { return vm.runInContext(expression, context); }, getSockets: () => sockets, setReplies(fn) { replyPolicy = fn; }, setPause(ms) { pauseMs = ms; },
    blockEncoding() { let release; const promise = new Promise(resolve => { release = resolve; }); blockedEncoding = { promise, release }; },
    async releaseEncoding() { const block = blockedEncoding; blockedEncoding = null; block.release(); await later(); },
    setSale(enabled, scope) { saleEnabled = enabled; saleScope = scope; },
    setDeviceProtocol(protocol) { store.getDeviceProtocolForAccount = () => protocol; },
    setDispatchPause(ms) { dispatchPause = ms; },
    setOwnHarvestActive(active) { ownHarvestActive = active; },
    initialWallet() { return vm.runInContext('loadInitialWallet()', context); },
  };
}

const service = 'gamepb.userpb.UserService';
const body = Buffer.from('{}');
async function settle(predicate) { for (let i = 0; i < 100 && !predicate(); i++) await new Promise(resolve => setImmediate(resolve)); }
function frame(row) { return { meta: { client_seq: row.sequence, service_name: service, method_name: row.method } }; }
async function fixture(callback) {
  const h = createHarness('request-lifecycle');
  try { await callback(h); } finally { await h.stop(); }
}

test('preparation within the original deadline sends once and receives success', () => fixture(async h => {
  h.blockEncoding(); h.setReplies(value => h.respond(value));
  const pending = h.network.sendMsgAsync(service, 'Read', body);
  await h.at(10000); assert.equal(h.transmissions.length, 0);
  await h.releaseEncoding(); await pending;
  assert.equal(h.transmissions.length, 1); assert.equal(h.state().pending, 0);
}));

test('automatic fruit sale rechecks the account policy after encryption without affecting manual sales', () => fixture(async h => {
  const itemService = 'gamepb.itempb.ItemService';
  h.setReplies(value => h.respond(value));
  for (const change of [
    () => h.setSale(true, 'golden'),
    () => h.setSale(false, 'both'),
    () => h.setDispatchPause(5000),
    () => h.setOwnHarvestActive(true),
    () => h.governor.setUrgentMode(true, baseNow + 5000),
  ]) {
    h.setSale(true, 'both');
    h.setDispatchPause(0);
    h.setOwnHarvestActive(false);
    h.governor.setUrgentMode(false);
    h.blockEncoding();
    const pending = h.network.sendMsgAsync(itemService, 'Sell', body, 2000, { automaticFruitSaleScope: 'both' });
    const outcome = pending.then(() => null, error => error);
    change();
    await h.releaseEncoding();
    const error = await outcome;
    assert.equal(error?.code, 'COMMERCE_PAUSED');
    assert.equal(error.isLocalRequestRejection, true);
    assert.equal(h.attempts.length, 0);
  }
  h.governor.setUrgentMode(false);
  await h.network.sendMsgAsync(itemService, 'Sell', body);
  h.setSale(true, 'golden');
  await h.network.sendMsgAsync(itemService, 'Sell', body, 2000, { automaticFruitSaleScope: 'golden' });
  assert.deepEqual(h.transmissions.map(row => row.method), ['Sell', 'Sell']);
}));

test('automatic fruit sale marks a deadline before wire as unsent and retains a socket send failure as uncertain', () => fixture(async h => {
  const sendSale = () => h.network.sendMsgAsync('gamepb.itempb.ItemService', 'Sell', body, 100, { automaticFruitSaleScope: 'both' });
  h.blockEncoding();
  const outcome = sendSale().then(() => null, error => error);
  await h.at(100);
  await h.releaseEncoding();
  const error = await outcome;
  assert.equal(error?.code, 'LOCAL_REQUEST_TIMEOUT');
  assert.equal(error.isLocalRequestRejection, true);
  assert.equal(h.attempts.length, 0);

  let attempted = false;
  h.socket.send = () => { attempted = true; throw new Error('synthetic write failure'); };
  await assert.rejects(sendSale(), error => error.message === 'synthetic write failure' && error.isLocalRequestRejection === undefined);
  assert.equal(attempted, true);
}));

test('expired preparation never sends late and the next heartbeat can recover', () => fixture(async h => {
  h.blockEncoding(); h.setReplies(value => h.respond(value)); await h.at(25000);
  await h.at(46000); await h.releaseEncoding();
  assert.equal(h.transmissions.length, 0, 'expired encoded heartbeat must not reach the socket');
  assert.equal(h.state().pending, 0); assert.equal(h.state().lastHeartbeatResponse, baseNow);
  await h.at(50000); assert.equal(h.transmissions.length, 1);
  assert.equal(h.state().lastHeartbeatResponse, baseNow + 50000);
}));

test('absolute deadline rejects late encoding even when the timeout task has not run', () => fixture(async h => {
  h.blockEncoding(); h.setReplies(value => h.respond(value)); let error;
  const pending = h.network.sendMsgAsync(service, 'Read', body).catch(value => { error = value; });
  h.advanceOnly(21000); await h.releaseEncoding(); await pending;
  assert.equal(error?.code, 'LOCAL_REQUEST_TIMEOUT'); assert.equal(h.transmissions.length, 0);
}));

test('synchronous final authority work cannot extend the original request deadline', () => fixture(async h => {
  let checks = 0;
  h.network.setSessionTransportHooks({ assertSend() { if (++checks === 3) h.advanceOnly(21000); } });
  h.setReplies(value => h.respond(value));
  let error; await h.network.sendMsgAsync(service, 'Read', body).catch(value => { error = value; });
  assert.equal(error?.code, 'LOCAL_REQUEST_TIMEOUT'); assert.equal(h.transmissions.length, 0);
}));

test('a successful reply after the deadline cannot beat an unprocessed timeout task', () => fixture(async h => {
  let error;
  const pending = h.network.sendMsgAsync(service, 'Read', body).catch(value => { error = value; });
  await later(); h.advanceOnly(21000); h.respond(frame(h.transmissions[0])); await pending;
  assert.equal(error?.code, 'LOCAL_REQUEST_TIMEOUT'); assert.equal(h.state().pending, 0);
}));

test('wall clock changes do not consume or extend a monotonic request deadline', () => fixture(async h => {
  h.blockEncoding(); h.setReplies(value => h.respond(value));
  const pending = h.network.sendMsgAsync(service, 'Read', body);
  h.advanceOnly(10000); h.jumpWall(86400000); await h.releaseEncoding(); await pending;
  assert.equal(h.transmissions.length, 1);
}));

test('stop immediately settles an unresolved preparation and its later completion cannot send', () => fixture(async h => {
  h.blockEncoding(); let settled = false;
  const pending = h.network.sendMsgAsync(service, 'Read', body).catch(() => { settled = true; });
  h.network.stopNetwork('synthetic stop'); await later();
  assert.equal(settled, true, 'stop must settle before encryption completes');
  await h.releaseEncoding(); await pending; assert.equal(h.transmissions.length, 0);
}));

test('cleanup settles preparations before clearing their timers', () => fixture(async h => {
  h.blockEncoding(); let settled = false;
  const pending = h.network.sendMsgAsync(service, 'Read', body).catch(() => { settled = true; });
  h.network.cleanup('synthetic cleanup'); await later(); assert.equal(settled, true);
  await h.releaseEncoding(); await pending; assert.equal(h.transmissions.length, 0);
}));

test('an encoded request stays bound to its original socket', () => fixture(async h => {
  h.blockEncoding(); h.setReplies(value => h.respond(value)); let rejected = false;
  const pending = h.network.sendMsgAsync(service, 'Read', body).catch(() => { rejected = true; });
  h.network.connect('SYNTHETIC_ONLY', () => {}); await h.releaseEncoding(); await pending;
  assert.equal(rejected, true); assert.equal(h.transmissions.length, 0);
}));

test('authority revocation after encoding still rejects without sending', () => fixture(async h => {
  h.blockEncoding(); let revoked = false;
  h.network.setSessionTransportHooks({ assertSend() { if (revoked) throw Object.assign(new Error('retired'), { code: 'SESSION_EPOCH_RETIRED' }); } });
  let error; const pending = h.network.sendMsgAsync(service, 'Read', body).catch(value => { error = value; });
  revoked = true; await h.releaseEncoding(); await pending;
  assert.equal(error?.code, 'SESSION_EPOCH_RETIRED'); assert.equal(h.transmissions.length, 0);
}));

test('synchronous reentry keeps each request timer and response associated with itself', () => fixture(async h => {
  let checks = 0; let inner; let outerError;
  h.network.setSessionTransportHooks({ assertSend(_service, method) {
    if (method === 'Outer' && ++checks === 2) inner = h.network.sendMsgAsync(service, 'Inner', body, 40000).catch(error => error);
  } });
  const outer = h.network.sendMsgAsync(service, 'Outer', body).catch(error => { outerError = error; });
  await later(); assert.equal(h.transmissions.length, 2);
  await h.at(21000); assert.equal(outerError?.code, 'LOCAL_REQUEST_TIMEOUT');
  h.respond(frame(h.transmissions.find(row => row.method === 'Inner'))); await inner; await outer;
  assert.equal(h.state().pending, 0);
}));

test('concurrent encoding still respects the final shared pending limit', () => fixture(async h => {
  h.blockEncoding(); const pending = [];
  for (let i = 0; i < 11; i++) pending.push(h.network.sendMsgAsync(service, 'Read', body).catch(error => error));
  await h.releaseEncoding(); assert.equal(h.transmissions.length, 10); assert.equal(h.state().pending, 10);
  for (const row of h.transmissions) h.respond(frame(row));
  const results = await Promise.all(pending);
  assert.equal(results.filter(value => value instanceof Error || /请求队列已满/.test(value?.message || '')).length, 1);
}));

test('explicit custom response timeouts retain their own total deadline', () => fixture(async h => {
  h.blockEncoding(); h.setReplies(value => h.respond(value));
  const pending = h.network.sendMsgAsync(service, 'Read', body, 40000);
  h.advanceOnly(30000); await h.releaseEncoding(); await pending; assert.equal(h.transmissions.length, 1);
}));

test('direct Login does not acquire an unintended 20 second response timeout', () => fixture(async h => {
  let calls = 0;
  await h.network.sendMsg(service, 'Login', body, error => { assert.equal(error == null, true); calls++; });
  h.advanceOnly(50000); h.respond(frame(h.transmissions[0])); await later(); assert.equal(calls, 1);
}));

test('cleanup after resolve prevents a queued old heartbeat continuation updating the new lifecycle', () => fixture(async h => {
  await h.at(25000); assert.equal(h.transmissions.length, 1);
  h.respond(frame(h.transmissions[0])); h.network.cleanup('before success continuation'); await later();
  assert.equal(h.state().lastHeartbeatResponse, baseNow);
}));

test('connecting with a custom device keeps configured headers but logs no device values', () => fixture(async h => {
  const values = { deviceBrand: 'FixtureBrand', deviceModel: 'FixtureModel', deviceMac: 'FixtureAddress',
    deviceId: 'FixtureDevice', imei: 'FixtureSerial', userAgent: 'FixtureAgent' };
  h.setDeviceProtocol({ enabled: true, ...values });
  h.network.connect('SYNTHETIC_ONLY', () => {});
  assert.equal(h.network.getWs().options.headers['User-Agent'], values.userAgent);
  assert.ok(h.logs.some(row => row.message === '已启用自定义设备配置'));
  for (const value of Object.values(values)) assert.ok(h.logs.every(row => !row.message.includes(value)));
  const logCount = h.logs.length;
  h.setDeviceProtocol({ enabled: false, ...values });
  h.network.connect('SYNTHETIC_ONLY', () => {});
  assert.equal(h.network.getWs().options.headers['User-Agent'], undefined);
  assert.ok(h.logs.slice(logCount).every(row => row.message !== '已启用自定义设备配置'));
}));

test('late events from an old socket cannot close or mutate the current connection', () => fixture(async h => {
  h.network.connect('SYNTHETIC_ONLY', () => {}); const first = h.network.getWs();
  const oldClose = first.listeners('close')[0]; const oldError = first.listeners('error')[0]; const oldOpen = first.listeners('open')[0];
  h.network.connect('SYNTHETIC_ONLY', () => {}); const current = h.network.getWs();
  oldClose(1006); oldError(new Error('Unexpected server response: 400')); await oldOpen();
  assert.equal(h.network.getWs(), current); assert.equal(current.readyState, 1); assert.equal(h.network.getWsErrorState().code, 0);
}));


test('final pause inspection cannot spend past the original deadline and then send', () => fixture(async h => {
  let checks = 0;
  h.setPauseReader(() => { if (++checks === 3) h.advanceOnly(21000); return 0; });
  h.setReplies(value => h.respond(value)); let error;
  await h.network.sendMsgAsync(service, 'Read', body).catch(value => { error = value; });
  assert.equal(error?.code, 'LOCAL_REQUEST_TIMEOUT'); assert.equal(h.transmissions.length, 0);
}));

test('direct requests without callbacks do not retain a pending response slot', () => fixture(async h => {
  assert.equal(await h.network.sendMsg(service, 'Read', body), true);
  assert.equal(h.state().pending, 0); if (h.state().active !== null) assert.equal(h.state().active, 0);
}));

test('a callback reentering during cleanup cannot leave another preparing request alive', () => fixture(async h => {
  h.blockEncoding(); let cancelled = 0; let nestedRejected = false;
  h.network.sendMsg(service, 'Login', body, () => {
    cancelled++; h.network.sendMsgAsync(service, 'Read', body).catch(() => { nestedRejected = true; });
  });
  h.network.cleanup('reentrant cleanup'); await later();
  assert.equal(cancelled, 1); assert.equal(nestedRejected, true);
  await h.releaseEncoding(); assert.equal(h.transmissions.length, 0);
}));

test('encoding failure settles once without sending or retaining response state', () => fixture(async h => {
  let recorded = 0;
  const original = h.governor.recordSent;
  h.governor.recordSent = function(...args) { recorded++; return Reflect.apply(original, this, args); };
  h.setEncrypt(async () => { throw new Error('synthetic encryption failure'); });
  await assert.rejects(h.network.sendMsgAsync(service, 'Read', body), /synthetic encryption failure/);
  assert.equal(h.transmissions.length, 0); assert.equal(h.state().pending, 0); assert.equal(recorded, 0);
}));

test('business-error breaker exemption remains separate from transport timeouts', () => fixture(async h => {
  const results = []; const original = h.governor.recordSent;
  h.governor.recordSent = function(...args) { results.push(args); return Reflect.apply(original, this, args); };
  h.setReplies(value => h.respond(value, 12345));
  await assert.rejects(h.network.sendMsgAsync(service, 'Read', body, 20000, { breakerExemptBusinessError: true }), /12345/);
  assert.equal(results.length, 1); assert.equal(results[0][2], false); assert.equal(results[0][4].breakerExempt, true);
}));

test('an old open initialization finishing after a socket replacement never sends a new Login', () => fixture(async h => {
  h.config.tsdkAceEnabled = true; h.blockRuntimeInit();
  h.network.connect('SYNTHETIC_ONLY', () => {}); const first = h.network.getWs();
  const opening = first.listeners('open')[0](); await later();
  h.network.connect('SYNTHETIC_ONLY', () => {}); const current = h.network.getWs();
  h.releaseRuntimeInit(); await opening;
  assert.equal(h.network.getWs(), current); assert.equal(h.transmissions.length, 0);
}));

test('an overdue nonzero reply is a timeout and cannot use business-error exemption', () => fixture(async h => {
  const results = [];
  const original = h.governor.recordSent;
  h.governor.recordSent = function(...args) { results.push(args); return Reflect.apply(original, this, args); };
  let error;
  const pending = h.network.sendMsgAsync(service, 'Read', body, 20000, { breakerExemptBusinessError: true }).catch(value => { error = value; });
  await later(); h.advanceOnly(21000); h.respond(frame(h.transmissions[0]), 12345); await pending;
  assert.equal(error?.code, 'LOCAL_REQUEST_TIMEOUT'); assert.equal(results.length, 1);
  assert.equal(results[0][2], false); assert.equal(results[0][4].breakerExempt, false);
}));


test('a governor-rejected request does not consume a protocol sequence before heartbeat', () => fixture(async h => {
  for (let i = 0; i < h.governor.TOTAL_LIMIT; i++) h.governor.recordSent('synthetic.Business', 'Read', true, baseNow);
  await assert.rejects(h.network.sendMsgAsync('synthetic.Business', 'Read', body), /budget_total/);
  h.setReplies(value => h.respond(value)); await h.at(25000);
  assert.equal(h.transmissions.length, 1); assert.equal(h.transmissions[0].method, 'Heartbeat');
  assert.equal(h.transmissions[0].sequence, 1); assert.equal(h.state().lastHeartbeatResponse, baseNow + 25000);
}));

test('permission and quiet rejection leave the next transmitted protocol sequence unchanged', () => fixture(async h => {
  h.network.setSessionTransportHooks({ assertSend() { throw Object.assign(new Error('retired'), { code: 'SESSION_EPOCH_RETIRED' }); } });
  await assert.rejects(h.network.sendMsgAsync(service, 'Read', body), /retired/);
  h.network.setSessionTransportHooks(null); h.setPause(60000);
  await assert.rejects(h.network.sendMsgAsync(service, 'Read', body), { code: 'LOCAL_BUSINESS_PAUSED' });
  h.setPause(0); h.setReplies(value => h.respond(value)); await h.network.sendMsgAsync(service, 'Read', body);
  assert.equal(h.transmissions.length, 1); assert.equal(h.transmissions[0].sequence, 1);
}));

test('a preparation that expires without transmission does not leave a protocol hole', () => fixture(async h => {
  h.blockEncoding(); const cancelled = h.network.sendMsgAsync(service, 'Slow', body, 1000).catch(error => error);
  await h.at(2000); await h.releaseEncoding(); await cancelled;
  h.setReplies(value => h.respond(value)); await h.network.sendMsgAsync(service, 'Read', body);
  assert.equal(h.transmissions.length, 1); assert.equal(h.transmissions[0].sequence, 1);
}));

test('a slow internal request expiring cannot delete a faster request using its first wire sequence', () => fixture(async h => {
  let release;
  h.setEncrypt(bytes => bytes.toString() === 'slow' ? new Promise(resolve => { release = () => resolve(bytes); }) : Promise.resolve(bytes));
  const slow = h.network.sendMsgAsync(service, 'Slow', Buffer.from('slow'), 1000).catch(error => error);
  const fast = h.network.sendMsgAsync(service, 'Fast', body, 40000).catch(error => error);
  await later(); assert.equal(h.transmissions.length, 1); assert.equal(h.transmissions[0].sequence, 1);
  await h.at(2000); assert.equal(h.state().pending, 1, 'expiry of an unsent internal id cannot erase wire1');
  h.respond(frame(h.transmissions[0])); const reply = await fast; assert.equal(reply.meta.method_name, 'Fast');
  release(); await later(); await slow; assert.equal(h.transmissions.length, 1);
}));

test('reverse preparation completion keeps each response associated with its actual wire sequence', () => fixture(async h => {
  let release;
  h.setEncrypt(bytes => bytes.toString() === 'slow' ? new Promise(resolve => { release = () => resolve(bytes); }) : Promise.resolve(bytes));
  const slow = h.network.sendMsgAsync(service, 'Slow', Buffer.from('slow'), 40000).catch(error => error);
  const fast = h.network.sendMsgAsync(service, 'Fast', body, 40000).catch(error => error);
  await later(); assert.equal(h.transmissions[0].sequence, 1); h.respond(frame(h.transmissions[0]));
  assert.equal((await fast).meta.method_name, 'Fast'); release(); await later();
  assert.equal(h.transmissions[1].sequence, 2); h.respond(frame(h.transmissions[1]));
  assert.equal((await slow).meta.method_name, 'Slow'); assert.equal(h.state().pending, 0);
}));

test('final pending-capacity rejection does not consume the next heartbeat wire sequence', () => fixture(async h => {
  h.blockEncoding(); const pending = [];
  for (let i = 0; i < 11; i++) pending.push(h.network.sendMsgAsync(service, 'Read', body).catch(error => error));
  await h.releaseEncoding(); assert.equal(h.transmissions.length, 10);
  assert.deepEqual(h.transmissions.map(row => row.sequence), Array.from({ length: 10 }, (_, i) => i + 1));
  for (const row of h.transmissions) h.respond(frame(row)); await Promise.all(pending);
  h.setReplies(value => h.respond(value)); await h.at(25000); assert.equal(h.transmissions.at(-1).sequence, 11);
}));

test('a socket send attempt is never assigned a reused protocol sequence after an exception', () => fixture(async h => {
  const original = h.socket.send;
  h.socket.send = () => { throw new Error('synthetic uncertain write'); };
  await assert.rejects(h.network.sendMsgAsync(service, 'Read', body), /synthetic uncertain write/);
  h.socket.send = original; h.setReplies(value => h.respond(value)); await h.network.sendMsgAsync(service, 'Read', body);
  assert.equal(h.transmissions.length, 1); assert.equal(h.transmissions[0].sequence, 2);
}));

test('reentrant governor rejection preserves both timer identity and later heartbeat sequence', () => fixture(async h => {
  for (let i = 0; i < h.governor.TOTAL_LIMIT; i++) h.governor.recordSent('synthetic.Business', 'Read', true, baseNow);
  let reentered = false; let rejected;
  h.network.setSessionTransportHooks({ assertSend(_service, method) {
    if (method === 'Heartbeat' && !reentered) { reentered = true; rejected = h.network.sendMsgAsync('synthetic.Business', 'Read', body).catch(error => error); }
  } });
  h.setReplies(value => h.respond(value)); await h.at(25000); await rejected; await h.at(50000);
  assert.deepEqual(h.transmissions.map(row => row.sequence), [1, 2]);
}));

test('active slowdown and exhausted business budget keep successful maintenance heartbeats running', () => fixture(async h => {
  for (let i = 0; i < 12; i++) h.governor.recordSent('synthetic.Business', 'Read', false, baseNow);
  for (let i = 12; i < h.governor.TOTAL_LIMIT; i++) h.governor.recordSent('synthetic.Business', 'Read', true, baseNow);
  assert.equal(h.governor.getBreakerState(baseNow).active, true);
  assert.equal(h.governor.checkRequest('synthetic.Business', 'Read', baseNow).allowed, false);
  h.setReplies(value => h.respond(value)); await h.at(75000);
  assert.equal(h.transmissions.length, 3); assert.equal(h.metrics.closeCalls, 0);
  assert.equal(h.state().lastHeartbeatResponse, baseNow + 75000);
  assert.equal(h.governor.getBreakerState(baseNow + 75000).active, true);
}));

test('an inbound blackhole after a healthy heartbeat reproduces50/75/100s without a governor send denial', () => fixture(async h => {
  for (let i = 0; i < 12; i++) h.governor.recordSent('synthetic.Business', 'Read', false, baseNow);
  let replied = false;
  h.setReplies(value => { if (!replied) { replied = true; h.respond(value); } });
  await h.at(125000);
  assert.equal(h.metrics.successfulRpcReplies, 1);
  assert.deepEqual(h.transmissions.filter(row => row.method === 'Heartbeat').map(row => row.atMs), [25000, 50000, 75000, 100000]);
  const warnings = h.logs.filter(row => row.message.includes('miss='));
  assert.deepEqual(warnings.map(row => row.message.match(/\((\d+)s/)[1]), ['50', '75', '100']);
  assert.equal(h.events.filter(row => row.code === 'heartbeat_timeout').length, 1);
}));

test('client 1.15+ logs in with PlayerLogin and enters the farm scene before business', () => fixture(async h => {
  const { configuredClientVersion } = require('../src/runtime/client-runtime-version');
  h.config.clientVersion = configuredClientVersion('wx', { platform: 'wx', clientVersion: '1.18.2.25_20261218' });
  h.config.tsdkAceEnabled = true;
  const build = require('../src/gameConfig/GameClientReference.json').wechatVersion;
  h.network.connect('SYNTHETIC_ONLY', () => {});
  const socket = h.getSockets().at(-1);
  const url = new URL(socket.url);
  assert.equal(url.searchParams.get('platform'), 'wx');
  assert.equal(url.searchParams.get('ver'), build);
  h.setReplies(frame => {
    if (frame.meta.method_name === 'PlayerLogin') {
      return h.respond(frame, 0, { basic: { gid: 42, name: 'fixture', level: 10 }, time_now_millis: baseNow });
    }
    if (frame.meta.method_name === 'PlayerSceneLogin') {
      return h.respond(frame, 0, { global_scene_id: 1, server_time: Math.floor(baseNow / 1000) });
    }
    return h.respond(frame);
  });
  socket.emit('open');
  // sendMsg 的登录回包在回调里继续推进，等场景登录完成后才能结束 fixture。
  await settle(() => h.logs.some(row => /农场场景登录完成|农场场景登录失败/.test(row.message)));
  assert.deepEqual(h.transmissions.slice(0, 2).map(row => row.method), ['PlayerLogin', 'PlayerSceneLogin']);
  const login = h.protoCalls.find(call => call.name === 'PlayerLoginRequest').value;
  assert.equal(login.game_scene_id, 1);
  // 微信独立 Code 不携带入口场景，渠道标记保持微信小游戏。
  assert.equal(login.scene_id, undefined);
  assert.equal(login.report_data.minigame_channel, 'other');
  assert.equal(login.device_info.client_version, build);
  await h.at(25000);
  assert.equal(h.protoCalls.find(call => call.name === 'HeartbeatRequest').value.client_version, build);
  const scene = h.protoCalls.find(call => call.name === 'PlayerSceneLoginRequest').value;
  assert.equal(scene.global_scene_id, 1);
  assert.ok(h.logs.some(row => /农场场景登录完成/.test(row.message)), 'scene login is confirmed before business');
  assert.ok(h.logs.some(row => /登录成功: fixture/.test(row.message)));
}));

test('only a confirmed farm login observes scene identifiers, without another request or a cross-connection cache', () => fixture(async h => {
  h.config.clientVersion = '1.18.0.6_20261201';
  h.config.tsdkAceEnabled = true;
  let ready = 0;
  h.network.connect('SYNTHETIC_ONLY', () => { ready++; });
  let pending;
  h.setReplies(frame => {
    if (frame.meta.method_name === 'PlayerLogin') {
      return h.respond(frame, 0, { basic: { gid: 42 }, unlocked_scene_ids: [71, 1, 71], guide_info: 'private' });
    }
    pending = frame;
  });
  h.getSockets().at(-1).emit('open');
  await settle(() => pending);
  assert.equal(h.network.getUserState().loginScene, undefined);
  h.respond(pending, 0, { global_scene_id: 1 });
  await settle(() => ready);
  assert.equal(ready, 1);
  assert.deepEqual(structuredClone(h.network.getUserState().loginScene), { farmConfirmedAt: baseNow, unlockedSceneIds: [1, 71] });
  assert.deepEqual(h.transmissions.map(row => row.method), ['PlayerLogin', 'PlayerSceneLogin']);
  assert.equal(h.network.reconnect(), true);
  assert.equal(h.network.getUserState().loginScene, undefined);
  h.setReplies(frame => h.respond(frame, 0, frame.meta.method_name === 'PlayerLogin'
    ? { basic: { gid: 42 } } : { global_scene_id: 1 }));
  h.getSockets().at(-1).emit('open');
  await settle(() => ready === 2);
  assert.equal(ready, 2);
  assert.equal(h.network.getUserState().loginScene, undefined);
}));

test('invalid or empty scene identifiers are unknown and cannot fail a login', async () => {
  for (const ids of [[], [0], [1, -1], ['1'], [1.25], [2147483648], Array.from({ length: 65 }, () => 1)]) {
    await fixture(async h => {
      h.config.clientVersion = '1.18.0.6_20261201';
      h.config.tsdkAceEnabled = true;
      let ready = false;
      h.network.connect('SYNTHETIC_ONLY', () => { ready = true; });
      h.setReplies(frame => h.respond(frame, 0, frame.meta.method_name === 'PlayerLogin'
        ? { basic: { gid: 42 }, unlocked_scene_ids: ids } : { global_scene_id: 1 }));
      h.getSockets().at(-1).emit('open');
      await settle(() => ready);
      assert.equal(ready, true);
      assert.equal(h.network.getUserState().loginScene, undefined);
    });
  }
});

test('a late version recommendation cannot downgrade a newer connection', () => fixture(async h => {
  const baseline = require('../src/runtime/client-runtime-version').platformVersion('wx');
  h.config.clientVersion = baseline;
  assert.equal(h.network.applyServerVersionInfo({ version_recommend: '9.0.0.1_20300101' }), true);
  assert.equal(h.network.applyServerVersionInfo({ version_recommend: baseline }), false);
  assert.equal(h.config.clientVersion, '9.0.0.1_20300101');
}));

test('client below 1.15 keeps the legacy Login layout and never sends a scene login', () => fixture(async h => {
  h.config.clientVersion = '1.14.0.1_20260101';
  h.setReplies(frame => (frame.meta.method_name === 'Login'
    ? h.respond(frame, 0, { basic: { gid: 42, name: 'fixture', level: 10 }, unlocked_scene_ids: [71] })
    : h.respond(frame)));
  await h.run('sendLogin(() => {})');
  await settle(() => h.logs.some(row => /登录成功: fixture/.test(row.message)));
  assert.equal(h.transmissions[0].method, 'Login');
  assert.equal(h.network.getUserState().loginScene, undefined);
  assert.ok(!h.transmissions.some(row => row.method === 'PlayerSceneLogin'));
  assert.equal(h.protoCalls.find(call => call.name === 'LoginRequest').value.scene_id, '1256');
}));

test('a failed scene login is reported without losing the authenticated connection', () => fixture(async h => {
  h.config.clientVersion = '1.18.0.6_20261201';
  h.setReplies(frame => {
    if (frame.meta.method_name === 'PlayerLogin') {
      return h.respond(frame, 0, { basic: { gid: 42, name: 'fixture', level: 10 }, unlocked_scene_ids: [71] });
    }
    if (frame.meta.method_name === 'PlayerSceneLogin') return h.respond(frame, 10001);
    return h.respond(frame);
  });
  await h.run('sendLogin(() => {})');
  await settle(() => h.logs.some(row => /农场场景登录失败/.test(row.message)));
  assert.ok(h.logs.some(row => /农场场景登录失败/.test(row.message)));
  assert.equal(h.network.getUserState().loginScene, undefined);
  assert.ok(h.transmissions.some(row => row.method === 'PlayerSceneLogin'));
}));

test('QQ reuses the upgraded build in the socket URL, PlayerLogin and heartbeat with a custom device', () => fixture(async h => {
  const { configuredClientVersion } = require('../src/runtime/client-runtime-version');
  h.config.platform = 'qq';
  h.config.tsdkAceEnabled = true;
  h.config.clientVersion = configuredClientVersion('qq', { platform: 'qq', clientVersion: '1.17.0.4_20261117' });
  const build = require('../src/gameConfig/GameClientReference.json').version;
  h.setDeviceProtocol({ enabled: true, deviceBrand: 'fixture', deviceModel: 'fixture' });
  h.network.connect('SYNTHETIC_ONLY', () => {});
  const socket = h.getSockets().at(-1);
  const url = new URL(socket.url);
  assert.equal(url.searchParams.get('platform'), 'qq');
  assert.equal(url.searchParams.get('ver'), build);
  h.setReplies(frame => h.respond(frame, 0, frame.meta.method_name === 'PlayerLogin'
    ? { basic: { gid: 42, name: 'fixture', level: 10 }, version_info: { version_recommend: '1.17.0.4_20261117' } }
    : { global_scene_id: 1 }));
  socket.emit('open');
  await settle(() => h.logs.some(row => /农场场景登录完成/.test(row.message)));
  assert.deepEqual(h.transmissions.slice(0, 2).map(row => row.method), ['PlayerLogin', 'PlayerSceneLogin']);
  const login = h.protoCalls.find(call => call.name === 'PlayerLoginRequest').value;
  assert.equal(login.device_info.client_version, build);
  assert.equal(login.device_info.sys_hardware, 'fixture fixture');
  assert.equal(login.report_data.minigame_channel, 'other-qq');
  await h.at(25000);
  assert.equal(h.protoCalls.find(call => call.name === 'HeartbeatRequest').value.client_version, build);
}));

test('login wallet is optional, survives reconnect, and never crosses a replaced socket', () => fixture(async h => {
  const { readInitialWallet } = require('../src/services/wallet-reconciliation');
  const user = h.network.getUserState();
  user.goldBean = 4;
  user.diamond = 7;
  let receive;
  const read = state => readInitialWallet({
    getBag: () => new Promise(resolve => { receive = resolve; }),
    getBagItems: reply => reply.items,
  }, state);
  h.network.connect('SYNTHETIC_ONLY', () => {}, read);
  const late = h.initialWallet();
  assert.equal(h.network.reconnect(), true);
  receive({ items: [{ id: 1004, count: 55 }, { id: 1005, count: 22 }] });
  await late;
  assert.deepEqual([user.goldBean, user.diamond], [4, 7]);
  const replenished = h.initialWallet();
  receive({ items: [{ id: 1004, count: 0 }, { id: 1005, count: 0 }] });
  await replenished;
  assert.deepEqual([user.goldBean, user.diamond], [4, 0]);
  const concurrent = h.initialWallet();
  user.goldBean = 91;
  receive({ items: [{ id: 1004, count: 20 }, { id: 1005, count: 12 }] });
  await concurrent;
  assert.deepEqual([user.goldBean, user.diamond], [91, 20]);
  h.network.connect('SYNTHETIC_ONLY', () => {}, async () => { throw new Error('bag read unavailable'); });
  await h.initialWallet();
  assert.deepEqual([user.goldBean, user.diamond], [91, 20]);
}));

for (const action of ['reconnect', 'stop', 'replace-after-reply']) {
  test(`an old scene reply cannot complete login after ${action}`, () => fixture(async h => {
    h.config.clientVersion = '1.18.0.6_20261201';
    let scene;
    const errors = [];
    h.network.networkEvents.on('ws_error', event => errors.push(event));
    h.setReplies(frame => {
      if (frame.meta.method_name === 'PlayerLogin') h.respond(frame, 0, { basic: { gid: 42, name: 'fixture' }, unlocked_scene_ids: [71] });
      if (frame.meta.method_name === 'PlayerSceneLogin') scene = frame;
    });
    await h.run('globalThis.completedLogins = 0; sendLogin(() => { globalThis.completedLogins += 1; })');
    await settle(() => scene);
    assert.ok(scene);
    if (action === 'replace-after-reply') h.respond(scene, 0, { global_scene_id: 1, server_time: 99 });
    if (action === 'stop') h.network.stopNetwork('panel');
    else assert.equal(h.network.reconnect(), true);
    const replacement = h.network.getWs();
    await later();
    assert.equal(h.run('globalThis.completedLogins'), 0);
    assert.equal(h.network.getUserState().loginScene, undefined);
    assert.equal(h.network.getWs(), replacement);
    assert.deepEqual(errors, []);
    assert.equal(h.logs.some(row => /农场场景登录(?:完成|失败)/.test(row.message)), false);
  }));
}

test('a login without a valid player identity never starts business with a previous player', async () => {
  for (const reply of [{}, { basic: { gid: 0 } }, { basic: { gid: 'unavailable' } }]) {
    await fixture(async h => {
      h.config.clientVersion = '1.18.0.6_20261201';
      const failures = [];
      h.network.networkEvents.on('ws_error', event => failures.push(event));
      h.setReplies(frame => h.respond(frame, 0, reply));
      await h.run('globalThis.completedLogins = 0; sendLogin(() => { globalThis.completedLogins += 1; })');
      await settle(() => failures.length || h.run('globalThis.completedLogins'));
      assert.equal(h.run('globalThis.completedLogins'), 0);
      assert.deepEqual(h.transmissions.map(row => row.method), ['PlayerLogin']);
      assert.equal(failures.length, 1);
      assert.equal(failures[0].code, require('../src/runtime/connection-errors').LOGIN_INIT_FAILED);
      assert.equal(h.network.getUserState().gid, 0);
      assert.equal(h.network.isConnected(), false);
    });
  }
});

async function openWithoutLoginReply(h) {
  const socket = h.network.getWs();
  const before = h.transmissions.length;
  assert.ok(socket);
  socket.emit('open');
  await settle(() => h.transmissions.length > before);
  assert.deepEqual(h.transmissions.slice(before).map(row => row.method), ['PlayerLogin']);
  return socket;
}

test('transport opens without a login reply exhaust the five reconnect delays once', () => fixture(async h => {
  h.config.tsdkAceEnabled = true;
  h.config.clientVersion = '1.18.1.14_20261210';
  const failures = [];
  h.network.networkEvents.on('reconnect_failed', event => failures.push(event.attempts));
  h.network.reconnect();
  const initial = h.metrics.websocketConstructions;
  let elapsed = 0;
  for (const [index, delay] of [2000, 4000, 8000, 16000, 30000].entries()) {
    const socket = await openWithoutLoginReply(h);
    socket.emit('close', 1006);
    await h.at(elapsed + delay - 1);
    assert.equal(h.metrics.websocketConstructions, initial + index);
    elapsed += delay;
    await h.at(elapsed);
    assert.equal(h.metrics.websocketConstructions, initial + index + 1);
  }
  const last = await openWithoutLoginReply(h);
  last.emit('close', 1006);
  last.emit('close', 1006);
  await h.at(elapsed + 60000);
  assert.deepEqual(failures, [5]);
  assert.equal(h.metrics.websocketConstructions, initial + 5);
}));

test('a current completed login restores the first reconnect delay and stop cancels it', () => fixture(async h => {
  h.config.tsdkAceEnabled = true;
  h.config.clientVersion = '1.18.1.14_20261210';
  h.network.reconnect();
  const old = await openWithoutLoginReply(h);
  old.emit('close', 1006);
  await h.at(2000);
  const candidate = await openWithoutLoginReply(h);
  old.emit('close', 1006);
  candidate.emit('close', 1006);
  await h.at(5999);
  assert.equal(h.network.getWs(), null);
  await h.at(6000);
  const live = h.network.getWs();
  assert.notEqual(live, candidate);
  h.setReplies(packet => h.respond(packet, 0, packet.meta.method_name.endsWith('Login')
    && packet.meta.method_name !== 'PlayerSceneLogin' ? { basic: { gid: 2, name: 'fixture' } } : { global_scene_id: 1 }));
  live.emit('open');
  await settle(() => h.logs.some(entry => entry.message.includes('农场场景登录完成')));
  assert.ok(h.logs.some(entry => entry.message.includes('农场场景登录完成')));
  live.emit('close', 1006);
  await h.at(7999);
  assert.equal(h.network.getWs(), null);
  await h.at(8000);
  assert.ok(h.network.getWs() && h.network.getWs() !== live);
  h.network.getWs().emit('close', 1006);
  const count = h.metrics.websocketConstructions;
  await h.stop();
  await h.at(78000);
  assert.equal(h.metrics.websocketConstructions, count);
}));
