'use strict';

const ROOT = 2026121600;
const RULES = 2026121601;
const SHOP = 2026121602;
const PHYSICAL = 2026121603;
const START = Date.parse('2026-12-18T14:00:00+08:00');
const STOP = Date.parse('2026-12-21T00:00:00+08:00');

function historicalList() {
  return [[ROOT, 1], [RULES, 34], [SHOP, 3], [PHYSICAL, 35]].map(([id, type]) => ({
    id, type, title: '邀友兑好礼', parentId: id === ROOT ? 0 : ROOT,
    visible: true, enabled: false, startTime: START / 1000, endTime: STOP / 1000 - 1,
  }));
}

function historicalOffers() {
  const goods = [
    [80013, '有机化肥(8小时)', 4], [80033, '有机罐头(8小时)', 4], [80003, '化肥(8小时)', 4],
    [80023, '罐头(8小时)', 4], [80001, '化肥(1小时)', 32],
  ];
  return goods.map(([id, name, count], index) => ({
    id: 400 + index, name, status: 2, owned: true, item: { id, count }, cost: { id: 1050, count: 1 },
  }));
}

module.exports = { ROOT, RULES, SHOP, PHYSICAL, START, STOP, historicalList, historicalOffers };
