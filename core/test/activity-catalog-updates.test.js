const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-catalog-update-'));
process.env.FARM_DATA_DIR = data;
test.after(() => fs.rmSync(data, { recursive: true, force: true }));
const { normalizeDiscoveryActivity } = require('../src/services/activity');
const { getItemById, getItemImageById } = require('../src/config/gameConfig');
const { calendarDto } = require('../src/services/solar-calendar');
const { computeReportDigest } = require('../src/services/activity-update-monitor');
const { recordUpdateDigest, captureUpdateBatch, updateTriggerFingerprint } = require('../src/services/game-update-digest');
const group = () => ({ id: 2026110100, children: [{ id: 2026110104, details: { shareReward: { currentScore: 140, daily: { rewardClaimed: false }, milestones: [{ id: 1, threshold: 10, state: 2, rewards: [{ itemId: 80002, itemCount: 1 }] }] } } }] });
const report = groups => ({ scannedAt: Date.now(), online: { available: true, activities: [], unknownActivityIds: [], groups } });
test('same activity detects new gift tiers, changed rewards and rules, while claim/score progress is stable and durable', () => {
  const root = group(); const a = report([root]); const original = computeReportDigest(a);
  recordUpdateDigest(data, a, original);
  const share = root.children[0].details.shareReward;
  share.currentScore++; share.daily.rewardClaimed = true; share.milestones[0].state = 3;
  assert.equal(computeReportDigest(a), original);
  const initial = recordUpdateDigest(data, a, original).unreviewed.length;
  share.milestones.push({ id: 2, threshold: 80, state: 2, rewards: [{ itemId: 101616, itemCount: 1 }] });
  assert.notEqual(computeReportDigest(a), original);
  const changed = recordUpdateDigest(data, a, computeReportDigest(a));
  assert.equal(changed.unreviewed.length, initial + 1);
  assert.equal(changed.unreviewed.at(-1).source, 'activities');
  assert.ok(updateTriggerFingerprint(captureUpdateBatch(data)), 'same-ID reward update must reach immediate evolution dispatch');
  assert.equal(recordUpdateDigest(data, a, computeReportDigest(a)).unreviewed.length, initial + 1);
  const missing = { ...a, online: { available: false, groups: [] } };
  assert.equal(recordUpdateDigest(data, missing, computeReportDigest(missing)).unreviewed.length, initial + 1);
  const failedGroup = report([{ id: root.id, error: 'read failed' }]);
  assert.equal(recordUpdateDigest(data, failedGroup, computeReportDigest(failedGroup)).unreviewed.length, initial + 1);
  share.milestones[1].rewards[0].itemCount = 2;
  assert.equal(recordUpdateDigest(data, a, computeReportDigest(a)).unreviewed.length, initial + 2);
  root.children[0].payload = { tips: { txt: ['新增礼包规则'] } };
  assert.equal(recordUpdateDigest(data, a, computeReportDigest(a)).unreviewed.length, initial + 3);
});
test('all returned share tiers/rewards survive decoding and new gifts resolve to usable gift items with dedicated icons', () => {
  const milestones = Array.from({ length: 35 }, (_, i) => ({ tier_id: i + 1, threshold: i * 10, state: 2, rewards: Array.from({ length: 25 }, () => ({ id: 101616, count: 1 })) }));
  const dto = normalizeDiscoveryActivity({ activity: { id: 2026110104 }, share_reward: { summary: { milestones } } });
  assert.equal(dto.details.shareReward.milestones.length, 35);
  assert.equal(dto.details.shareReward.milestones[34].rewards.length, 25);
  for (const id of [101616, 101617]) {
    assert.equal(getItemById(id).name, '奶茶券惊喜礼包');
    assert.equal(getItemById(id).can_use, 1);
    assert.match(getItemImageById(id), /101616_icon_s4_shareTeaPack/);
    assert.match(getItemById(id).desc, /概率/);
  }
});
test('立冬 uses dynamic window/rewards and manual options; absent server state remains explicitly unavailable', () => {
  const now = 1794150000;
  const row = { id: 403, window_status: 2, open_start_time: now - 10, open_end_time: now + 10, rewards: [{ id: 1002, count: 200 }] };
  const dto = calendarDto({ server_time: now, events: [row], seasons: [] });
  assert.equal(dto.events[0].name, '立冬');
  assert.match(dto.events[0].question, /北方/);
  assert.equal(dto.events[0].options.length, 4);
  assert.equal(dto.events[0].canClaim, true);
  assert.equal(dto.events[0].canAnswer, true);
  assert.equal(Object.hasOwn(dto.events[0], 'answerIndex'), false);
  const missing = calendarDto({ server_time: now, events: [], seasons: [] }).missingEvents.find(event => event.id === 403);
  assert.equal(missing.stateAvailable, false);
  assert.equal(missing.canClaim, false);
  assert.equal(missing.canAnswer, false);
});

test('同编号兑换报价用实际解码的商品、数量、币种和价格区分，个人持有状态不触发更新', () => {
  const folder = fs.mkdtempSync(path.join(data, 'quote-'));
  const offer = { id: 411, name: '活动商品', item: { id: 200000, count: 1 }, cost: { id: 1055, count: 388 } };
  const snapshot = row => report([normalizeDiscoveryActivity({
    activity: { id: 2026122200 },
    children: [{ activity: { id: 2026122202, parent_id: 2026122200 }, exchange_shop: { items: [row] } }],
  })]);
  const baseline = snapshot(offer);
  const initial = computeReportDigest(baseline);
  const record = value => recordUpdateDigest(folder, value, computeReportDigest(value));
  assert.equal(record(baseline).unreviewed.length, 1);
  const owned = snapshot({ ...offer, owned: true, status: 5 });
  owned.online.groups[0].children[0].details.exchangeShop.items[0].exchangeLimit = 3;
  assert.equal(computeReportDigest(owned), initial);
  assert.equal(record(owned).unreviewed.length, 1);
  assert.equal(record(report([{ id: 2026122200, error: 'unavailable' }])).unreviewed.length, 1);
  for (const [key, change] of [['cost', { count: 389 }], ['cost', { id: 1004 }], ['item', { count: 2 }], ['item', { id: 610314 }]]) {
    const row = { ...offer, [key]: { ...offer[key], ...change } };
    const changed = snapshot(row);
    assert.notEqual(computeReportDigest(changed), initial);
    const prior = updateTriggerFingerprint(captureUpdateBatch(folder));
    record(changed);
    const next = updateTriggerFingerprint(captureUpdateBatch(folder));
    assert.notEqual(next, prior);
    record(changed);
    assert.equal(updateTriggerFingerprint(captureUpdateBatch(folder)), next);
  }
  const malformed = snapshot({ ...offer, cost: { id: 1055 } });
  assert.deepEqual(malformed.online.groups[0].children[0].details.exchangeShop, { items: [], amountsVerified: false });
});

test('雪乡价格缺失保留上次有效目录，不影响其他来源，真实空报价仍触发复查', () => {
  const folder = fs.mkdtempSync(path.join(data, 'partial-shop-'));
  const row = { id: 417, name: '雪乡种子礼包', item: { id: 101628, count: 1 }, cost: { id: 1055, count: 1 } };
  const quote = items => report([normalizeDiscoveryActivity({
    activity: { id: 2026122200 },
    children: [{ activity: { id: 2026122202, parent_id: 2026122200 }, exchange_shop: { items } }],
  })]);
  const record = value => recordUpdateDigest(folder, value, computeReportDigest(value));
  const valid = quote([row]);
  const missing = quote([{ ...row, cost: { id: 1055 } }]);
  const empty = quote([]);
  const first = record(valid);
  const before = updateTriggerFingerprint(captureUpdateBatch(folder));
  assert.equal(first.unreviewed.length, 1);
  const partial = record(missing);
  assert.equal(partial.sourceHashes.activities, first.sourceHashes.activities);
  assert.equal(partial.unreviewed.length, 1);
  assert.equal(record(valid).unreviewed.length, 1);
  assert.equal(updateTriggerFingerprint(captureUpdateBatch(folder)), before);
  assert.notEqual(computeReportDigest(missing), computeReportDigest(empty));
  const fresh = fs.mkdtempSync(path.join(data, 'first-missing-'));
  assert.equal(recordUpdateDigest(fresh, missing, computeReportDigest(missing)).sourceHashes.activities, undefined);
  missing.online.unknownActivityIds = [2099010100];
  missing.endedActivityIds = [2026121700];
  missing.online.gameUpdateEvidence = { sources: { clientVersion: { status: 'ok', factsHash: 'b'.repeat(64) } } };
  const other = record(missing);
  assert.equal(other.sourceHashes.activities, first.sourceHashes.activities);
  assert.deepEqual(other.unreviewed.map(entry => entry.source || entry.kind), ['activities', 'unknown', 'ended', 'clientVersion']);
  const removed = record(empty);
  assert.notEqual(removed.sourceHashes.activities, first.sourceHashes.activities);
  assert.equal(removed.unreviewed.at(-1).source, 'activities');
  assert.equal(record(empty).unreviewed.length, removed.unreviewed.length);
});

test('extending price coverage is silent only for an exact previous catalog snapshot', () => {
  const snapshot = price => report([{ id: 1, children: [{ id: 2, details: {
    exchangeShop: { amountsVerified: true, items: [{ id: 7, itemId: 8, itemCount: 1, price, currencyId: 9 }] },
  } }] }]);
  const sha = x => require('node:crypto').createHash('sha256').update(JSON.stringify(x)).digest('hex');
  const { activityCatalog } = require('../src/services/activity-catalog-facts');
  const initial = snapshot(10);
  const saved = activityCatalog(initial.online.groups);
  saved[0].children[0].shop[0].length = 5;
  for (const mode of ['same', 'repriced', 'other', 'missing', 'stale', 'incomplete']) {
    const dir = fs.mkdtempSync(path.join(data, 'upgrade-'));
    const before = { version: 2, unreviewed: [], updatedAt: initial.scannedAt, sourceHashes: { activities: sha(saved) } };
    fs.writeFileSync(path.join(dir, 'activity-update-digest.json'), JSON.stringify(before));
    const previous = structuredClone(initial);
    if (mode === 'other') previous.online.groups[0].title = 'Different';
    if (mode === 'stale') previous.scannedAt--;
    if (mode === 'incomplete') previous.online.groups[0].children[0].details.exchangeShop.amountsVerified = false;
    const scanned = snapshot(mode === 'repriced' ? 11 : 10);
    const result = recordUpdateDigest(dir, scanned, computeReportDigest(scanned), mode === 'missing' ? null : previous);
    assert.equal(result.unreviewed.length, mode === 'same' ? 0 : 1, mode);
    assert.equal(result.sourceHashes.activities, sha(activityCatalog(scanned.online.groups)));
    assert.equal(recordUpdateDigest(dir, scanned, computeReportDigest(scanned), scanned).unreviewed.length, result.unreviewed.length);
  }
});
