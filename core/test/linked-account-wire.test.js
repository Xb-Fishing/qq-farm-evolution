'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-linked-wire-'));
process.env.FARM_DATA_DIR = dataDir;
process.env.FARM_SESSION_ROLE = 'host';
const store = require('../src/models/store');
const { loadProto, types } = require('../src/utils/proto');
const { supportsLinkedHarvestGuard } = require('../src/runtime/linked-account-wire');

test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
test.before(() => loadProto());

const service = 'gamepb.plantpb.PlantService';
const smallGid = 21001;
const mainGid = 21002;
const source = path.resolve(__dirname, '../src/utils/network.js');
const realRequire = createRequire(source);

function makeAccounts({ linked = true } = {}) {
  const add = gid => store.addOrUpdateAccount({ platform: 'qq', username: 'fixture-owner', gid }).accounts.at(-1);
  const small = add(smallGid);
  const main = add(mainGid);
  if (linked) store.setHarvestLink(small.id, main.id);
  return { small, main, linkId: store.getHarvestLink(small.id).linkId };
}

function createNetwork(t, account, gameGid) {
  process.env.FARM_ACCOUNT_ID = account.id;
  const module = { exports: {} };
  let announceEncoding, releaseEncoding;
  const encoding = new Promise(resolve => { announceEncoding = resolve; });
  const encodingWait = new Promise(resolve => { releaseEncoding = resolve; });
  const writes = [];
  const ctx = vm.createContext({
    module, exports: module.exports,
    require(name) {
      if (name === './crypto-wasm') return { setRuntime() {}, encryptBuffer: bytes => {
        announceEncoding();
        return encodingWait.then(() => bytes);
      } };
      if (name === '../runtime/own-quiet-wire') return { install() {} };
      if (name === './gateway-token') return { createGatewayToken: () => 'fixture' };
      return realRequire(name);
    },
  });
  vm.runInContext(fs.readFileSync(source, 'utf8'), ctx, { filename: source });
  ctx.socket = Object.assign(new EventEmitter(), {
    readyState: 1,
    send(bytes) {
      const frame = types.GateMessage.decode(bytes);
      writes.push(types.HarvestRequest.decode(frame.body));
      ctx.wireSequence = Number(frame.meta.client_seq);
      queueMicrotask(() => vm.runInContext('pendingCallbacks.get(wireSequence)(null, Buffer.alloc(0))', ctx));
    },
    close() { this.readyState = 3; },
  });
  ctx.gameGid = gameGid;
  vm.runInContext('ws = socket; userState.gid = gameGid; CONFIG.platform = "qq";', ctx);
  t.after(() => { releaseEncoding(); module.exports.stopNetwork('fixture cleanup'); delete process.env.FARM_ACCOUNT_ID; });
  return {
    writes, encoding, releaseEncoding,
    send(hostGid, guard, all = false) {
      const body = types.HarvestRequest.encode({ host_gid: hostGid, land_ids: [1], is_all: all }).finish();
      return module.exports.sendMsgAsync(service, 'Harvest', body, undefined, { linkedHarvestGuard: guard });
    },
  };
}

function visitorGuard({ small, main, linkId }) {
  return { role: 'visitor', smallId: small.id, mainId: main.id, linkId, gameGid: mainGid, smallGid,
    at: Date.now(), smallGeneration: small.sessionGeneration, mainGeneration: main.sessionGeneration };
}

function ownGuard({ small, main, linkId }) {
  return { role: 'owner', smallId: small.id, mainId: linkId ? main.id : null, linkId, gameGid: smallGid };
}

const revoked = { code: 'LOCAL_LINKED_HARVEST_REVOKED', isLocalRequestRejection: true };

test('creating a link while an unlinked owner request is encoding blocks the wire write', async t => {
  const accounts = makeAccounts({ linked: false });
  const net = createNetwork(t, accounts.small, smallGid);
  const request = net.send(smallGid, ownGuard(accounts), true);
  await net.encoding;
  store.setHarvestLink(accounts.small.id, accounts.main.id);
  net.releaseEncoding();
  await assert.rejects(request, revoked);
  assert.deepEqual(net.writes, []);
});

test('changing a link while an owner request is encoding blocks the wire write', async t => {
  const accounts = makeAccounts();
  const net = createNetwork(t, accounts.small, smallGid);
  const request = net.send(smallGid, ownGuard(accounts));
  await net.encoding;
  store.setHarvestLink(accounts.small.id, null);
  store.setHarvestLink(accounts.small.id, accounts.main.id);
  net.releaseEncoding();
  await assert.rejects(request, revoked);
  assert.deepEqual(net.writes, []);
});

test('persisted visitor settings win over its local config while encoding', async t => {
  const accounts = makeAccounts();
  const net = createNetwork(t, accounts.main, mainGid);
  const request = net.send(smallGid, visitorGuard(accounts));
  await net.encoding;
  store.setAutomation('friend_steal', false, accounts.main.id);
  store.applyConfigSnapshot({ automation: { friend_steal: true } }, { accountId: accounts.main.id, persist: false });
  assert.equal(store.isAutomationOn('friend_steal', accounts.main.id), true);
  net.releaseEncoding();
  await assert.rejects(request, revoked);
  assert.deepEqual(net.writes, []);
});

test('visitor writes are limited to the linked identity, selected lands and current online authorization', async t => {
  const accounts = makeAccounts();
  const net = createNetwork(t, accounts.main, mainGid);
  const visitor = visitorGuard(accounts);
  net.releaseEncoding();
  await assert.rejects(net.send(49999, visitor), revoked);
  await assert.rejects(net.send(smallGid, visitor, true), revoked);
  await assert.rejects(net.send(smallGid, { ...visitor, mainGeneration: '' }), revoked);
  await assert.rejects(net.send(smallGid, { ...visitor, at: visitor.at - 31000 }), revoked);
  await assert.rejects(net.send(smallGid, undefined), revoked);
  assert.deepEqual(net.writes, []);

  store.applyConfigSnapshot({ friendQuietHours: { pauseUntil: new Date(Date.now() + 60_000).toISOString() } }, { accountId: accounts.main.id });
  await assert.rejects(net.send(smallGid, visitor), revoked);
  store.applyConfigSnapshot({ friendQuietHours: { pauseUntil: '' } }, { accountId: accounts.main.id });
  store.addOrUpdateAccount({ id: accounts.small.id, autoLogin: false });
  await assert.rejects(net.send(smallGid, visitor), revoked);
  store.addOrUpdateAccount({ id: accounts.small.id, autoLogin: true });
  await net.send(smallGid, visitor);
  assert.deepEqual(net.writes.map(request => [Number(request.host_gid), request.land_ids.map(Number), request.is_all]), [[smallGid, [1], false]]);
});

test('persistent business only advertises protection when its physical host declares the supported version', t => {
  const prior = process.env.FARM_SESSION_BUSINESS;
  const priorBridge = globalThis.__farmSessionBridge;
  t.after(() => {
    if (prior === undefined) delete process.env.FARM_SESSION_BUSINESS;
    else process.env.FARM_SESSION_BUSINESS = prior;
    globalThis.__farmSessionBridge = priorBridge;
  });
  delete process.env.FARM_SESSION_BUSINESS;
  assert.equal(supportsLinkedHarvestGuard(), true);
  process.env.FARM_SESSION_BUSINESS = '1';
  globalThis.__farmSessionBridge = { readFacts: () => ({ game: {} }) };
  assert.equal(supportsLinkedHarvestGuard(), false);
  globalThis.__farmSessionBridge = { readFacts: () => ({ game: { linkedHarvestGuardVersion: 1 } }) };
  assert.equal(supportsLinkedHarvestGuard(), true);
});
