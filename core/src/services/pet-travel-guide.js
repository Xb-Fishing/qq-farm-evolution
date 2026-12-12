'use strict';

// Sichuan collection. Keys, prices and the exchange flag belong to the book,
// not to the order in which a particular account discovered its cards.
const catalog = require('../gameConfig/TravelItems.json');
const cards = catalog.filter(row => row.travel_card?.book === 1).map(({ id, name, travel_card: card }) =>
  ({ id, name, stars: card.stars, cost: card.cost, exchange: card.exchange }));
const cardById = new Map(cards.map(row => [row.id, row]));
const milestones = [[5, 1002, 200], [10, 1002, 200], [20, 610211, 1], [30, 1002, 300], [40, 1002, 688]];
const experience = [200, 1000, 1200, 1400, 1600, 1800, 2000, 2200, 3000, 3400, 3800, 4200, 4600, 5000, 5400, 5800, 6200, 6600, 7000, 7400, 7800, 8200, 8600, 9000, 9400, 9800, 10200, 10600, 11000, -1];
const skills = [
  [2, '见识广', '基础经验 +5%'],
  [4, '好想家', '游历耗时 −5%'],
  [6, '多看看', '基础经验 +10%'],
  [8, '不会累', '疲劳时间 −10%'],
  [10, '写给你', '来信概率 +5%'],
  [12, '寻宝犬', '隐藏地点概率 +15%'],
  [14, '写给你', '来信概率 +5%'],
  [16, '不会累', '疲劳时间 −10%'],
  [18, '多看看', '基础经验 +10%'],
  [20, '写给你', '来信概率 +5%'],
  [22, '机灵鬼', '食物兑换金币 −10%'],
  [24, '不会累', '疲劳时间 −10%'],
  [26, '写给你', '来信概率 +5%'],
  [28, '多看看', '基础经验 +10%'],
  [30, '不会累', '疲劳时间 −10%'],
].map(([level, name, effect]) => ({ level, name, effect }));
const keepsakes = catalog.filter(row => row.travel_collection === 4010601).map(row => [row.id, row.name]);

function eventNames(ids) {
  const names = [];
  // Some events have a second variant that awards the same card.
  const variants = [2, 3, 6, 7, 10, 11, 14, 15, 18, 19];
  for (const id of Array.isArray(ids) ? ids : []) {
    const index = id >= 700022 ? variants[id - 700022] : id - 700000;
    const card = index && cardById.get(1700000 + index);
    if (card && !names.includes(card.name)) names.push(card.name);
  }
  return names;
}

module.exports = { cards, cardById, milestones, skills, experience, keepsakes, eventNames };
