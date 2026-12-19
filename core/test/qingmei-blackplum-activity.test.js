const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const qingmei = require('../src/services/qingmei-activity');
const activityService = require('../src/services/activity');
const gameConfig = require('../src/config/gameConfig');

test('琼酿换万金（黑布林）活动常量：2026-12-18 新一期 ID / 道具 / 分享参数', () => {
  assert.equal(qingmei.QINGMEI_GROUP_ACTIVITY_ID, 2026121700);
  assert.equal(qingmei.QINGMEI_DAILY_ACTIVITY_ID, 2026121701);
  assert.equal(qingmei.QINGMEI_BREW_ACTIVITY_ID, 2026121702);
  assert.equal(qingmei.QINGMEI_SEED_ITEM_ID, 20017);
  assert.equal(qingmei.QINGMEI_ITEM_ID, 40017);
  assert.equal(qingmei.QINGMEI_REWARD_ITEM_ID, 1005);
  assert.equal(qingmei.QINGMEI_DAILY_GRANT_ID, 5);
  assert.equal(qingmei.QINGMEI_DAILY_SEED_COUNT, 24);
  assert.equal(qingmei.QINGMEI_SHARE_SOURCE, 32);
  assert.equal(qingmei.QINGMEI_SHARE_SCENE, 216);
  assert.equal(qingmei.QINGMEI_ACTIVITY_BEGIN_SEC, 1797573600);
  assert.equal(qingmei.QINGMEI_ACTIVITY_END_SEC, 1798214399);
  for (const name of ['getQingmeiActivity', 'claimQingmeiDailySeed', 'startQingmeiBrew', 'continueQingmeiBrew', 'settleQingmeiBrew'])
    assert.equal(typeof qingmei[name], 'function', name);
});

test('activity.js 导出新活动 ID，activity-update 的 knownActivityIds 可识别', () => {
  assert.equal(activityService.QINGMEI_GROUP_ACTIVITY_ID, 2026121700);
  assert.equal(activityService.QINGMEI_DAILY_ACTIVITY_ID, 2026121701);
  assert.equal(activityService.QINGMEI_BREW_ACTIVITY_ID, 2026121702);
  const known = Object.entries(activityService)
    .filter(([key, value]) => key.endsWith('_ACTIVITY_ID') && Number.isFinite(Number(value)))
    .map(([, value]) => Number(value));
  for (const id of [2026121700, 2026121701, 2026121702]) assert.ok(known.includes(id));
});

test('已补黑布林种子 20017 / 果实 40017 的本地物品与植物索引', () => {
  assert.equal(gameConfig.getItemById(20017)?.name, '黑布林种子');
  assert.equal(gameConfig.getItemById(20017)?.type, 5);
  assert.equal(gameConfig.getItemById(40017)?.name, '黑布林');
  assert.equal(gameConfig.getPlantBySeedId(20017)?.name, '黑布林');
  assert.equal(gameConfig.getPlantBySeedId(20017)?.fruit?.id, 40017);
  assert.ok(gameConfig.getSeedImageBySeedId(20017));
  assert.ok(gameConfig.getItemImageById(40017));
  assert.equal(gameConfig.isSeedItem(20017), true);
  const plantImages = path.join(__dirname, '../src/gameConfig/plant_images/Crop_17');
  assert.ok(fs.existsSync(path.join(plantImages, '1.png')));
});

test('activitypb 新活动协议消息可编码/解码', async () => {
  const proto = require('../src/utils/proto');
  await proto.loadProto();
  const reply = proto.types.ActivityOperateReply;
  const encoded = reply.encode(reply.create({
    id: 2026121702,
    cmd: 7,
    qingmei_brew_started: { base_gold: 100 },
    qingmei_quote: { round: 1, unit_price: 5, total_gold: 50, doubled: true },
    qingmei_settlement: { settlement_mode: 2, total_gold: 77, reward: { id: 1005, count: 77 } },
    rewards: [{ id: 1005, count: 77 }],
  })).finish();
  const decoded = reply.decode(encoded);
  assert.equal(Number(decoded.qingmei_quote.round), 1);
  assert.equal(Number(decoded.qingmei_settlement.total_gold), 77);
  assert.equal(Number(decoded.qingmei_brew_started.base_gold), 100);

  const nodeReply = reply.decode(reply.encode(reply.create({
    group: { activity: { id: 2026121702, title: '琼酿换万金' }, qingmei_brew_data: { base_gold: 100, current_round: 1, max_rounds: 3, reward_item_id: 1005 }, qingmei_daily_seed: { claimed: false, grant: { grant_id: 5, item: { id: 20017, count: 24 } } } },
  })).finish());
  assert.equal(Number(nodeReply.group.qingmei_brew_data.max_rounds), 3);
  assert.equal(Number(nodeReply.group.qingmei_daily_seed.grant.grant_id), 5);
  assert.equal(Number(nodeReply.group.qingmei_brew_data.reward_item_id), 1005);
});

test('sharepb.ReportShareRequest 支持 field_1 / field_4', async () => {
  const proto = require('../src/utils/proto');
  await proto.loadProto();
  const t = proto.types.ReportShareRequest;
  const buf = t.encode(t.create({ field_1: 32, field_4: 216 })).finish();
  const d = t.decode(buf);
  assert.equal(d.field_1, 32);
  assert.equal(d.field_4, 216);
});
