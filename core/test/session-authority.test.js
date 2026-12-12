const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const vm = require('node:vm'); const { EventEmitter } = require('node:events'); const { createRequire } = require('node:module');
const prefix = path.resolve(os.tmpdir(), 'session-policy-authority-'); assert.equal(path.dirname(prefix), path.resolve(os.tmpdir()));
const temporary = fs.mkdtempSync(prefix); process.env.FARM_DATA_DIR = temporary;
test.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
const { createSessionBusinessRuntime } = require('../src/runtime/session-business-runtime');
const { createSessionHostCore } = require('../src/runtime/session-host-core');
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { resolve, promise }; };
const actorRoot = path.resolve(temporary, 'actor'); const entry = path.resolve(actorRoot, 'core/src/runtime/session-business-entry.js');
assert.ok(entry.startsWith(temporary + path.sep)); fs.mkdirSync(path.dirname(entry), { recursive: true, mode: 0o700 });
fs.writeFileSync(entry, `
const path=require('node:path');const {parentPort,workerData}=require('node:worker_threads');
const root=${JSON.stringify(path.resolve(__dirname, '../src'))};const {encode,decode}=require(path.join(root,'runtime/session-codec'));
const gate=require(path.join(root,'runtime/business-gate')).createBusinessGate(workerData.epoch);
const bridge=require(path.join(root,'runtime/session-business-bridge')).createSessionBusinessBridge({port:parentPort,gate,initialFacts:decode(workerData.facts),ownHarvestSaleFence:workerData.ownHarvestSaleFence});
bridge.setAppliedRevision(1);let continueBatch;const waiting=new Promise(done=>{continueBatch=done;});
async function control(method,args){
 if(method==='prepare')return true;if(method==='activate'){gate.activate();return true;}
 if(method==='resumeProducers'||method==='events')return true;
 if(method==='quiesce'){await gate.quiesce();return null;}
 if(method==='syncConfig'){bridge.setAppliedRevision(args.__revision);return true;}
 if(method==='send'&&args.phase==='continue'){continueBatch();return true;}
 if(method!=='send')throw new Error('unsupported fixture control');
 return gate.run('root-batch',async()=>{
  if(args.phase==='harvest_priority'){bridge.setOwnHarvestActive(args.active);return true;}
  if(args.phase==='automatic_sale')return bridge.network.sendMsgAsync('gamepb.itempb.ItemService','Sell',Buffer.from([4]),2000,{automaticFruitSaleScope:'both'});
  if(args.phase==='manual_sale')return bridge.network.sendMsgAsync('gamepb.itempb.ItemService','Sell',Buffer.from([5]),2000);
  if(args.phase==='before_rpc'){parentPort.postMessage({type:'phase',phase:'before_rpc'});await waiting;
   return gate.run('nested-batch',()=>bridge.network.sendMsgAsync('synthetic.Service','Write',Buffer.from([1])));}
  const result=await bridge.network.sendMsgAsync('synthetic.Service','Write',Buffer.from([2]));
  require(path.join(root,'services/stats')).recordOperation('harvest',7);
  bridge.network.correctSessionWallet('seedCost',{amounts:[7]});
  let nextCode='';try{await gate.run('next-old-decision',()=>bridge.network.sendMsgAsync('synthetic.Service','Write',Buffer.from([3])));}catch(error){nextCode=error.code;}
  return {body:result.body,nextCode};
 });}
parentPort.on('message',message=>{if(message.kind!=='business_control')return;
 Promise.resolve().then(()=>control(message.method,decode(message.body))).then(value=>({value}),error=>({error}))
 .then(reply=>parentPort.postMessage({kind:'business_reply',id:message.id,body:encode(reply)}));});
parentPort.postMessage({kind:'business_boot'});
`, { mode: 0o600 });

for (const phase of ['before_rpc', 'settle_sent']) {
  test(`a batch keeps its original policy across await and settles already-sent work: ${phase}`, { timeout: 30000 }, async () => {
    let revision = 1; let sequence = 1; let wallet = 100; let harvested = 0; const attempted = []; const sent = []; const reached = deferred(); const reply = deferred();
    const facts = () => ({ sequence: sequence++, host: { accountId: 'synthetic-policy' }, game: {
      connectionEpoch: 1, configRevision: revision, connected: true, readyState: 1, socketPresent: true,
      userState: { gold: wallet }, status: {}, clock: { serverTimeMs: 0, localTimeAtSync: 0 } } });
    const runtime = await createSessionBusinessRuntime({ target: { runtimeRoot: actorRoot }, epoch: `synthetic-${phase}`,
      config: {}, facts: facts(), read: facts, query: () => ({ value: 0, facts: facts() }),
      command: (method, args) => {
        if (method === 'stats.recordOperation') { assert.equal(args[0], 'harvest'); harvested += args[1]; }
        else { assert.equal(method, 'wallet.seedCost'); wallet -= args[0].amounts[0]; }
        return { value: undefined, facts: facts() };
      },
      onMaster: message => { if (message.type === 'phase') reached.resolve(); },
      request: async (_id, args) => {
        attempted.push(args.configRevision);
        if (args.configRevision !== revision) throw Object.assign(new Error('policy changed'), { code: 'SESSION_CONFIG_CHANGED' });
        sent.push(Buffer.from(args.body)); reached.resolve(); await reply.promise;
        return { value: { body: Buffer.from('confirmed') }, facts: facts() };
      } });
    try {
      await runtime.prepare(); await runtime.activate([]);
      const outcome = runtime.send({ phase }).then(value => ({ value }), error => ({ error }));
      await reached.promise; revision = 2; await runtime.syncConfig({ __revision: revision });
      if (phase === 'before_rpc') await runtime.send({ phase: 'continue' }); else reply.resolve();
      const result = await outcome;
      if (phase === 'before_rpc') {
        assert.equal(result.error?.code, 'SESSION_CONFIG_CHANGED'); assert.deepEqual(attempted, [1]);
        assert.equal(sent.length, 0); assert.equal(wallet, 100); assert.equal(harvested, 0);
      } else {
        assert.deepEqual(result.value.body, Buffer.from('confirmed')); assert.equal(result.value.nextCode, 'SESSION_CONFIG_CHANGED');
        assert.deepEqual(attempted, [1, 1]); assert.equal(sent.length, 1); assert.equal(wallet, 93); assert.equal(harvested, 7);
      }
    } finally { reply.resolve(); await runtime.terminate(); }
  });
}

test('a fatal automatic sale reply preserves its unsent proof without marking later shared errors', async () => {
  let sequence = 0;
  let requests = 0;
  const facts = () => ({ sequence: ++sequence, host: { accountId: 'synthetic-sale' }, game: {
    connectionEpoch: 1, configRevision: 1, connected: true, readyState: 1, socketPresent: true,
    userState: { gid: 80 }, status: {}, clock: { serverTimeMs: 0, localTimeAtSync: 0 },
  } });
  const runtime = await createSessionBusinessRuntime({ target: { runtimeRoot: actorRoot }, epoch: 'synthetic-fatal-sale',
    config: {}, facts: facts(), read: facts, query: () => ({ value: 0, facts: facts() }), ownHarvestSaleFence: new SharedArrayBuffer(4),
    request: async (_id, args) => {
      requests++;
      assert.equal(args.options.automaticFruitSaleScope, 'both');
      throw Object.assign(new Error('synthetic session retired before wire'),
        { code: 'SESSION_EPOCH_RETIRED', isSessionAuthorityRejection: true });
    } });
  try {
    await runtime.prepare();
    await runtime.activate([]);
    await assert.rejects(runtime.send({ phase: 'automatic_sale' }), {
      code: 'SESSION_EPOCH_RETIRED', isSessionAuthorityRejection: true,
    });
    await assert.rejects(runtime.send({ phase: 'automatic_sale' }), error =>
      error.code === 'SESSION_EPOCH_RETIRED' && error.isSessionAuthorityRejection === undefined);
    assert.equal(requests, 1);
  } finally { await runtime.terminate(); }
});

test('the real Worker fences encrypted automatic sales across harvest and business replacement', { timeout: 30000 }, async t => {
  const sent = [];
  const runtimes = [];
  let encoding;
  let reply;
  const game = {
    snapshot: () => ({ connectionEpoch: 1, configRevision: 1, connected: true, readyState: 1, socketPresent: true,
      userState: { gid: 80 }, status: {}, clock: { serverTimeMs: 0, localTimeAtSync: 0 } }),
    syncConfig: config => config, query: () => 0, onEvent() {},
    async request(args, guard) {
      if (encoding) {
        encoding.ready.resolve();
        await encoding.done.promise;
      }
      guard();
      sent.push(args.body[0]);
      if (reply) {
        reply.ready.resolve();
        await reply.done.promise;
      }
      return { body: Buffer.from('confirmed') };
    },
  };
  const host = createSessionHostCore({ identity: { hostId: 'synthetic-sale-host', accountId: 'synthetic-sale' }, game,
    validateTarget: async target => target,
    async createBusiness(options) {
      const runtime = await createSessionBusinessRuntime(options);
      runtimes.push(runtime);
      return runtime;
    },
  });
  t.after(async () => {
    encoding?.done.resolve();
    reply?.done.resolve();
    await Promise.all(runtimes.map(runtime => runtime.terminate()));
  });
  const target = commit => ({ runtimeRoot: actorRoot, commit, sourceFingerprint: commit });
  await host.attach(target('first'), {});
  const first = runtimes[0];
  const automaticSale = { phase: 'automatic_sale' };
  const harvest = active => first.send({ phase: 'harvest_priority', active });
  const notSent = { code: 'COMMERCE_PAUSED', isLocalRequestRejection: true };
  assert.deepEqual((await first.send(automaticSale)).body, Buffer.from('confirmed'));
  assert.deepEqual(sent.splice(0), [4]);
  for (const finishEarly of [false, true]) {
    encoding = { ready: deferred(), done: deferred() };
    const rejected = assert.rejects(first.send(automaticSale), notSent);
    await encoding.ready.promise;
    await harvest(true);
    if (finishEarly) await harvest(false);
    encoding.done.resolve();
    await rejected;
    encoding = null;
    assert.deepEqual(sent, []);
    if (!finishEarly) {
      await assert.rejects(first.send(automaticSale), notSent);
      await harvest(false);
    }
  }
  reply = { ready: deferred(), done: deferred() };
  const alreadySent = first.send(automaticSale);
  await reply.ready.promise;
  await harvest(true);
  reply.done.resolve();
  assert.deepEqual((await alreadySent).body, Buffer.from('confirmed'));
  reply = null;
  assert.deepEqual((await first.send({ phase: 'manual_sale' })).body, Buffer.from('confirmed'));
  await host.attach(target('second'), {});
  assert.deepEqual((await runtimes[1].send(automaticSale)).body, Buffer.from('confirmed'));
  assert.deepEqual(sent, [4, 5, 4]);
});

test('a Worker on an older host defers automatic sales and retains the manual sale path', async t => {
  const sent = [];
  const facts = () => ({ sequence: 1, host: { accountId: 'synthetic-sale' }, game: {
    connectionEpoch: 1, configRevision: 1, connected: true, readyState: 1, socketPresent: true,
    userState: { gid: 80 }, status: {}, clock: { serverTimeMs: 0, localTimeAtSync: 0 },
  } });
  const runtime = await createSessionBusinessRuntime({ target: { runtimeRoot: actorRoot }, epoch: 'synthetic-old-host',
    config: {}, facts: facts(), read: facts, query: () => ({ value: 0, facts: facts() }),
    request: async (sequence, args) => {
      sent.push([sequence, args.body[0]]);
      return { value: { body: Buffer.from('confirmed') }, facts: facts() };
    } });
  t.after(() => runtime.terminate());
  await runtime.prepare();
  await runtime.activate([]);
  await assert.rejects(runtime.send({ phase: 'automatic_sale' }), { code: 'COMMERCE_PAUSED', isLocalRequestRejection: true });
  assert.deepEqual((await runtime.send({ phase: 'manual_sale' })).body, Buffer.from('confirmed'));
  assert.deepEqual(sent, [[1, 5]]);
});

test('the real adapter refuses business before login and rechecks login/policy after asynchronous encoding', async () => {
  const filename = path.resolve(__dirname, '../src/runtime/session-game-adapter.js'); const native = createRequire(filename); const module = { exports: {} };
  const account = { id: 'synthetic-adapter', platform: 'wx', credentialGeneration: 'synthetic-grant' };
  const state = {}; const socket = { readyState: 1 }; let hooks; let ready; let sent = 0; let encoding;
  let requestPolicy = { enabled: true, total60s: 80, friend60s: 80, method60s: 30 };
  const governor = require('../src/services/request-governor');
  const network = { setSessionTransportHooks: value => { hooks = value; }, networkEvents: new EventEmitter(),
    getWs: () => socket, isConnected: () => true, getUserState: () => state, getWsErrorState: () => ({}), getAceStatus: () => ({}),
    getRequestProfile: governor.getRequestProfile,
    connect: (_code, callback) => { ready = callback; }, stopNetwork: () => {},
    sendMsgAsync: async (service, method) => { if (encoding) await encoding.promise; hooks.assertSend(service, method); sent++; return { body: Buffer.from('ok') }; } };
  // connect starts from no socket, then the fixture exposes an OPEN socket.
  let socketPresent = false; network.getWs = () => socketPresent ? socket : null;
  const runtimeConfig = {};
  const replacements = { '../utils/network': network, '../services/stats': {}, '../services/status': { setStatusPlatform: () => {}, setRecordGoldExpHook: () => {}, updateStatusGold() {}, statusData: {} },
    '../services/request-governor': governor, '../models/store': { getAccounts: () => ({ accounts: [account] }),
      getConfigSnapshot: () => ({ requestPolicy }),
      applyConfigSnapshot: config => { if (config.requestPolicy) requestPolicy = config.requestPolicy; }, getFriendQuietHours: () => ({ idleProtectionEnabled: true }) },
    '../utils/idle-protection': { getIdleProtectionUntil: () => 0 },
    '../utils/utils': { setLogHook: () => {}, getServerClockSnapshot: () => ({}) },
    '../utils/proto': { loadProto: async () => {} }, '../config/config': { CONFIG: runtimeConfig, updateRuntimeConfig: patch => Object.assign(runtimeConfig, patch) } };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, exports: module.exports, Buffer, process, queueMicrotask,
    Uint8Array, require: name => replacements[name] || native(name) }, { filename });
  const adapter = await module.exports.createSessionGameAdapter({ account });
  try {
    const config = adapter.syncConfig({ policy: 'first' }); const args = { service: 'synthetic.Service', method: 'Write', body: Buffer.from([1]), configRevision: config.__revision };
    await assert.rejects(adapter.request(args, () => {}), { code: 'SESSION_GAME_NOT_READY' }); assert.equal(sent, 0);
    for (const [service, method] of [['gamepb.userpb.UserService', 'Login'], ['gamepb.userpb.UserService', 'Heartbeat'], ['gamepb.acepb.AceService', 'AntiData']])
      assert.doesNotThrow(() => hooks.assertSend(service, method));
    adapter.command('network.connect', ['synthetic-code']); socketPresent = true; ready();
    state.gold = 100;
    const debit = { previousGold: 100, amounts: [7] };
    adapter.command('wallet.seedCost', [debit]);
    adapter.command('wallet.seedCost', [debit]);
    assert.equal(state.gold, 93);
    adapter.command('wallet.saleFallback', [{ previousGold: 100, gain: 8 }]);
    assert.equal(state.gold, 93);
    adapter.command('wallet.saleFallback', [{ previousGold: 93, gain: 8 }]);
    assert.equal(state.gold, 101);
    state.gold = 0;
    adapter.command('wallet.seedCost', [{ previousGold: 101, amounts: [5] }]);
    adapter.command('wallet.saleFallback', [{ previousGold: 101, gain: 100 }]);
    assert.equal(state.gold, 0);
    encoding = deferred(); const pending = adapter.request(args, () => {}); network.networkEvents.emit('disconnect'); encoding.resolve();
    await assert.rejects(pending, { code: 'SESSION_GAME_NOT_READY' }); assert.equal(sent, 0);
    ready(); encoding = deferred(); const stale = adapter.request(args, () => {}); adapter.syncConfig({ policy: 'second' }); encoding.resolve();
    await assert.rejects(stale, { code: 'SESSION_CONFIG_CHANGED' }); assert.equal(sent, 0);
    const scopedSale = { ...args, service: 'gamepb.itempb.ItemService', method: 'Sell', options: { automaticFruitSaleScope: 'both' } };
    await assert.rejects(adapter.request(scopedSale, () => {}), { code: 'SESSION_CONFIG_CHANGED', isSessionAuthorityRejection: true });
    assert.equal(sent, 0);
    encoding = null; const fresh = { ...args, configRevision: adapter.snapshot().configRevision };
    assert.deepEqual((await adapter.request(fresh, () => {})).body, Buffer.from('ok')); assert.equal(sent, 1);
    const changed = { enabled: false, total60s: 140, friend60s: 60, method60s: 45, rosterBonusPer100: 60 };
    adapter.syncConfig({ requestPolicy: changed });
    assert.equal(adapter.snapshot().requestPolicy.supported, true);
    assert.equal(adapter.snapshot().requestPolicy.enabled, false);
    assert.equal(adapter.query('governor.getRequestProfile').policy.friend60s, 60);
    assert.equal(adapter.command('governor.setRosterSize', [500]), true);
    const profile = adapter.query('network.getRequestProfile');
    assert.equal(profile.totalLimit, 440);
    assert.equal(profile.policy.total60s, 140);
    assert.equal(profile.perMethodLimit, 45);
    assert.equal(profile.friendLimit, 60);
  } finally { governor.resetForTest(); adapter.dispose(); }
});
