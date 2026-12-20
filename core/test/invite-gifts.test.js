'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { ROOT, SHOP, START, STOP, historicalList, historicalOffers } = require('./fixtures/retired-invite-gifts');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-invite-retirement-'));
process.env.FARM_DATA_DIR = dir;
process.env.ACTIVITY_LOCAL_SCAN_ENABLED = 'false';
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const endpoint = '/api/activity/invite-gifts';
const account = 'synthetic-account';

for (const now of [START, STOP]) {
  test(`retired GET and POST return 404 without touching the provider at ${new Date(now).toISOString()}`, async t => {
    t.mock.method(Date, 'now', () => now);
    const { registerAdminGameUpdateRoutes } = require('../src/controllers/admin-game-update-routes');
    const touches = [];
    const provider = new Proxy({}, {
      get(_target, method) {
        touches.push(method);
        return () => {
          if (method === 'getStatus') return { connection: { connected: true } };
          if (method === 'getGamePanelReadScope') return 'fixture-worker';
          if (method === 'getActivityDiscoveryList') return [];
          throw new Error(`Unexpected provider call: ${String(method)}`);
        };
      },
    });
    const app = express();
    registerAdminGameUpdateRoutes({
      app, provider, getAccountIdFromRequest: req => req.get('x-account-id'),
      canAccessAccount: () => true, sendProviderError: res => res.sendStatus(502),
    });
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
    await once(server, 'listening');
    const { address: host, port } = server.address();
    const statuses = [];
    for (const method of ['GET', 'POST']) {
      const status = await new Promise((resolve, reject) => {
        const request = http.request({ host, port, path: endpoint, method, headers: { 'x-account-id': account } }, response => {
          response.once('error', reject);
          response.once('end', () => resolve(response.statusCode));
          response.resume();
        });
        request.once('error', reject);
        request.end();
      });
      statuses.push(status);
    }
    assert.deepEqual({ statuses, touches }, { statuses: [404, 404], touches: [] });
  });
}

async function scan(t, list) {
  const { registerAdminActivityUpdateRoutes } = require('../src/controllers/admin-activity-update-routes');
  const monitor = require('../src/services/activity-update-monitor');
  t.after(() => monitor.stopActivityUpdateMonitor());
  const calls = [];
  registerAdminActivityUpdateRoutes({
    app: express(), requireAdminToken: (_req, _res, next) => next(),
    provider: {
      getAccounts: () => ({ accounts: [{ id: account, running: true }] }),
      isAccountRunning: () => true,
      getStatus: () => ({ connection: { connected: true } }),
      async getActivityDiscoveryList(id) {
        calls.push(['list', id]);
        return list;
      },
      async getActivityGroupSnapshot(id, root, uid) {
        calls.push(['group', id, root, uid]);
        return { id: root };
      },
      async getBag(id) { calls.push(['bag', id]); },
    },
  });
  const report = await monitor.runActivityUpdateScan();
  assert.equal(report.online.available, true);
  return { online: report.online, calls };
}

test('four expired IDs seen in List are historical, with no detail request even for an unknown child', async t => {
  t.mock.method(Date, 'now', () => STOP);
  const newChild = 2026121699;
  const list = [...historicalList(), { id: newChild, parentId: ROOT }];
  const { online, calls } = await scan(t, list);
  assert.deepEqual(calls, [['list', account], ['bag', account]]);
  assert.deepEqual(online.groups, []);
  assert.deepEqual(online.checkedActivityIds, []);
  assert.deepEqual(online.unknownActivityIds, []);
});

test('only listed active roots are read, including a reopened historical root and an unknown sibling', async t => {
  t.mock.method(Date, 'now', () => STOP);
  const [root, ...children] = historicalList();
  const reopened = { ...root, startTime: STOP / 1000, endTime: STOP / 1000 + 3600 };
  const sibling = 2026121690;
  const child = sibling + 1;
  const orphan = sibling + 2;
  const list = [
    reopened, ...children, { ...reopened, id: sibling },
    { id: child, parentId: sibling }, { id: orphan, parentId: sibling + 3 },
  ];
  const { online, calls } = await scan(t, list);
  assert.deepEqual(calls, [
    ['list', account], ['group', account, sibling, ''], ['group', account, ROOT, ''], ['bag', account],
  ]);
  assert.deepEqual(online.unknownActivityIds, [sibling, child, orphan]);
  assert.deepEqual(online.checkedActivityIds, [ROOT]);
  assert.deepEqual(online.groups.map(({ id, reviewKind }) => [id, reviewKind]), [
    [sibling, 'candidate'], [ROOT, 'known-active'],
  ]);
});

test('a new child under the reopened root uses one root read within the existing scan budgets', async t => {
  t.mock.method(Date, 'now', () => STOP);
  const activity = require('../src/services/activity');
  const knownIds = [
    activity.NANGUA_SHOP_ACTIVITY_ID, activity.HELU_ACTIVITY_ID, activity.STAR_ACTIVITY_ID,
    activity.QIXI_ACTIVITY_ID, activity.WEATHER_ACTIVITY_ID, activity.CHARITY_ACTIVITY_ID,
  ];
  const active = { visible: true, enabled: true, startTime: STOP / 1000, endTime: STOP / 1000 + 3600 };
  const unknownRoots = Array.from({ length: 22 }, (_, index) => ({ ...active, id: 2026121800 + index }));
  const [root, ...children] = historicalList();
  const reopened = { ...root, ...active, endTime: active.endTime + 1 };
  const newChild = { id: 2026121699, parentId: ROOT };
  const list = [reopened, ...children, newChild, ...unknownRoots,
    ...knownIds.map(id => ({ ...active, id }))];
  const { online, calls } = await scan(t, list);
  assert.deepEqual(online.unknownActivityIds, [newChild.id, ...unknownRoots.map(row => row.id)]);
  const candidates = [ROOT, ...unknownRoots.slice(0, 19).map(row => row.id)];
  assert.deepEqual(online.checkedActivityIds, [ROOT, ...knownIds.slice(0, 3)]);
  assert.deepEqual(calls, [['list', account],
    ...[...candidates, ...knownIds.slice(0, 3)].map(id => ['group', account, id, '']),
    ['bag', account]]);
});

function assertQuotes(items) {
  assert.deepEqual(items.map(({ itemId, itemCount, price }) => [itemId, itemCount, price]),
    historicalOffers().map(({ item, cost }) => [item.id, item.count, cost.count]));
  for (const offer of items) {
    assert.equal(offer.currencyName, '活动兑换券');
    assert.equal(offer.itemTypeLabel, '道具');
    assert.equal(offer.statusLabel, '商品报价');
    assert.equal(offer.exchangeLimit, null);
    assert.equal(offer.isRepeatable, null);
    assert.equal(offer.ownedBlocksExchange, null);
  }
}

function offersWithInvalidCounts() {
  const items = historicalOffers();
  for (const [key, counts] of [['item', [undefined, 0, -1]], ['cost', [undefined, 0, '9007199254740992']]]) {
    for (const count of counts) {
      const row = items[0];
      items.push({ ...row, id: 900 + items.length, [key]: { id: row[key].id, count } });
    }
  }
  return items;
}

test('historical offers validate the original quantities, including hex-encoded items, without inferring eligibility', async () => {
  const { types, loadProto } = require('../src/utils/proto');
  await loadProto();
  const { normalizeDiscoveryActivity } = require('../src/services/activity');
  for (const hex of [false, true]) {
    const encode = item => Buffer.from(types.CoreItem.encode(types.CoreItem.fromObject(item)).finish()).toString('hex');
    const items = offersWithInvalidCounts().map(row => hex ? { ...row, item: encode(row.item), cost: encode(row.cost) } : row);
    const node = normalizeDiscoveryActivity({ activity: { id: SHOP, parent_id: ROOT }, exchange_shop: { items } });
    assertQuotes(node.details.exchangeShop.items);
  }
});

test('group raw-body fallback also treats former invite shop items as quotes', async t => {
  const { types, loadProto } = require('../src/utils/proto');
  await loadProto();
  const network = require('../src/utils/network');
  const rows = offersWithInvalidCounts();
  const payload = types.ActivityGetGroupReply.fromObject({
    group: { activity: { id: ROOT }, children: [{ activity: { id: SHOP, parent_id: ROOT }, exchange_shop: { items: rows } }] },
  });
  const body = types.ActivityGetGroupReply.encode(payload).finish();
  const send = t.mock.method(network, 'sendMsgAsync', async (service, method, data) => {
    assert.equal(service, 'gamepb.activitypb.ActivityService');
    assert.equal(method, 'GetGroup');
    assert.equal(Number(types.ActivityGetGroupRequest.decode(data).id), ROOT);
    return { body };
  });
  // The service captures the transport at import time. Restore the cached live
  // module after loading an instance bound to the isolated fixture transport.
  const servicePath = require.resolve('../src/services/activity');
  const previous = require.cache[servicePath];
  delete require.cache[servicePath];
  let getActivityGroupSnapshot;
  try {
    ({ getActivityGroupSnapshot } = require(servicePath));
  } finally {
    require.cache[servicePath] = previous;
  }
  const snapshot = await getActivityGroupSnapshot(ROOT);
  assert.equal(send.mock.callCount(), 1);
  assertQuotes(snapshot.children[0].details.exchangeShop.items);
  assertQuotes(snapshot.discoveryEvidence.fallbackDetails.exchangeShop.items);
});
