'use strict';

const { cities, foods, personalSupplies } = require('./pet-travel-model');
const { isInt } = require('./feature-journal');

const { quantity, rewardsAt, travelPass, passOf, albumOf: readAlbum } = require('./pet-travel-season');
const specialties = [140101011, 140101021, 140102011, 140102021, 140103021, 140103011, 140104011, 140104021, 140105021, 140105011];
const speeds = { 90001: 1, 90002: 1, 90003: 2, 90011: 2, 90021: 5, 90031: 5 };
const hidden = 4010601;

const routes = foods.map(([id, , city], i) => {
  const start = 1700001 + Math.floor(i / 2) * 4;
  const side = i % 2;
  const cards = [specialties[i], specialties[i] + 1, start + side, start + 1 + side, start + 2 + side];
  return { id, city, cards, side, start, adjacent: foods[i ^ 1][2] };
});
const bookIds = new Set(routes.flatMap(row => row.cards));

function mapOf(data) {
  const visits = {};
  for (const row of data?.cities || []) {
    const id = Number(row.city);
    if (!cities[id]) continue;
    const visited = Number(row.visits) || (Number(row.at) > 0 ? 1 : 0);
    if (isInt(visited)) visits[id] = visited;
  }
  return visits;
}

function albumOf(data) {
  return readAlbum(data, bookIds);
}

// The city-specific cards and event cards overlap between paired destinations.
// Use the food weights for route priority, not as a promised arrival percentage.
function preferredFood(options, progress) {
  const cards = new Set(progress?.album?.cards || []);
  const visits = progress?.visits || {};
  const needs = new Map(routes.map(route => {
    const missing = route.cards.filter(id => !cards.has(id)).length;
    const count = visits[route.city] || 0;
    return [route.city, { missing, count, priority: (!count ? 100 : 0) + missing * 10 + 6 / (1 + count) }];
  }));
  return options.map(food => {
    const route = routes.find(row => row.id === food.id);
    const city = needs.get(route.city);
    const other = needs.get(route.adjacent);
    const score = 7 * city.priority + 3 * other.priority + (route.side ? 2 : 0) + Math.min(10, food.count) / 10;
    return { food, route, score, missing: city.missing, visits: city.count };
  }).sort((a, b) => b.score - a.score || a.food.id - b.food.id)[0];
}

function chooseToy(toys, route, progress) {
  const available = id => toys.find(toy => toy.id === id && toy.count > 0);
  if (progress?.visits && !progress.visits[hidden] && available(70110000)) return available(70110000);
  const cards = new Set(progress?.album?.cards || []);
  const exclusive = route.side ? 70110001 : 70110008;
  if (!cards.has(route.start + (route.side ? 3 : 0)) && available(exclusive)) return available(exclusive);
  if (!cards.has(route.start + 1) || !cards.has(route.start + 2)) {
    const shared = available(70110004) || available(70110003);
    if (shared) return shared;
  }
  return [exclusive, 70110004, 70110003].map(available).find(Boolean) || null;
}

function preferredDog(dogs, priority = []) {
  for (const id of priority) {
    const ready = dogs.find(dog => dog.id === id && dog.state === 'idle');
    if (ready) return ready;
  }
}

function chooseDog(dogs, toy, level, lastDog, priority) {
  function rating(dog) {
    const hiddenTrip = toy?.id === 70110000;
    const hiddenSkill = dog.id === 90031 && hiddenTrip;
    const earnsExp = [90002, 90011, 90031].includes(dog.id) && level < 21;
    const improvesEvents = dog.id === 90021 && !!toy && !hiddenTrip;
    return (speeds[dog.id] || 0) * 2 + (hiddenSkill ? 30 : 0) + (improvesEvents ? 12 : 0)
      + (earnsExp ? 4 : 0) + (dog.id === lastDog ? 0 : 1);
  }
  return preferredDog(dogs, priority)
    || dogs.filter(dog => dog.state === 'idle').sort((a, b) => rating(b) - rating(a) || a.id - b.id)[0];
}

function affordsGold(wallet, cost) {
  const balance = wallet?.known === true ? quantity(wallet.amount) : null;
  return balance !== null && isInt(cost, 1) && BigInt(balance) >= BigInt(cost);
}

// Only the host packs luggage. A guest chooses an eligible dog independently
// of the personal trip's duration, stock, destination and purchase budget.
function guestPlan(record, panel) {
  const p = record.policy;
  const idle = panel.dogs.filter(d => d.state === 'idle' && d.id !== panel.reservedGuard);
  const dog = !p.smart && p.autoDepart && p.dogId ? idle.find(d => d.id === p.dogId)
    : (p.rotateGuard && idle.find(d => d.id === record.guardReleased))
      || chooseDog(idle, null, panel.level, record.lastDog, p.dogPriority);
  return dog ? { action: 'start', dogId: dog.id } : null;
}

function smartPlan(record, panel, gold) {
  const progress = record.progress;
  const wait = reason => ({ reason });
  if (panel.canInitial) return { action: 'initial', reason: '先领取免费的初始行囊' };
  if (panel.starter) return wait('正在核对免费初始行囊，领取前不会购买补给或派出宠物');
  if (panel.canClaim) return { action: 'letter', reason: '有新来信，先收取奖励' };
  if (panel.canSettle) return { action: 'settle', reason: '宠物已归家，先结算本次游历' };
  if (panel.stage === 'preparing') return wait('已收拾好行囊，正在等待启程');
  if (panel.stage === 'traveling') return wait('途中自动收信，归家后结算并安排下一趟');
  if (panel.stage === 'returning') return wait('正在同步归家行程');
  if (!panel.guardKnown) return wait('稍后核对守卫犬，保留当前守卫');
  if (!panel.canStart) return wait('正在核对上一趟行程与行囊');
  const dogs = !panel.reservedGuard ? panel.dogs : panel.dogs.filter(d => d.id !== panel.reservedGuard);
  if (panel.reservedGuard && !dogs.some(d => d.state === 'idle'))
    return wait('已为看家首选留岗，其他宠物空闲后再出发');
  if (!dogs.some(dog => dog.state === 'idle')) return wait('暂无空闲宠物，休息结束后自动接班');
  const applyPolicy = record.policy.smart;
  // A specific toy is required for this personal trip. Check before any food purchase.
  const { choice, requested, missingToy, count, options } = personalSupplies(applyPolicy ? record.policy : { smart: true }, panel);
  if (missingToy)
    return wait(`指定玩具${requested?.name || ''}不足，暂停个人出游和补购食物`);
  const { buyFoodIds, dailyGold, buyForBetterRoute } = record.policy;
  const preferred = applyPolicy && record.policy.foodPriority?.map(id => options.find(food => food.id === id)).find(Boolean);
  const stock = options.length ? preferredFood(preferred ? [preferred] : options, progress) : null;
  const toy = stock && (choice === 'auto' ? chooseToy(panel.toys, stock.route, progress) : requested);
  // The secret destination is chosen by the toy, regardless of the food.
  const betterRoute = stock && !preferred && applyPolicy && buyForBetterRoute === true && toy?.id !== 70110000;
  function supply() {
    // The quiet-hours exception covers a shortage, never a route upgrade.
    if (panel.dailyQuiet && (stock || !panel.allowQuietBuy)) return wait('静默时段仅使用现有库存');
    if (buyFoodIds?.length === 0) return wait('补购名单为空，仅使用已有库存');
    const cost = food => (count - food.count) * food.order.price;
    const quoted = panel.foods.filter(row => row.order && row.unlocked && row.count < count && row.order.remaining >= count - row.count
      && (!buyFoodIds || buyFoodIds.includes(row.id)));
    if (!quoted.length && buyFoodIds) return wait('名单中的金币食物暂不可购');
    if (!quoted.length) return wait('食物不足，等待金币商品上架或限购恢复');
    if (panel.goldLocked) return wait('今日游历只使用库存，明日按原设置恢复补购');
    if (!panel.canBuy || panel.awaitingSupply || record.replenishment) return wait('正在核对补给，暂不重复下单');
    if (record.blocked?.buy?.until > panel.now) return wait('暂未到补购重查时间');
    const affordable = quoted.filter(row => cost(row) <= dailyGold - record.spent);
    if (!affordable.length) return wait('今日金币补给额度不足，有库存或明日额度恢复后继续');
    const wallet = gold();
    const safe = affordable.filter(row => affordsGold(wallet, cost(row)));
    if (!safe.length) return wait('金币余额不足或暂时不可读，稍后再检查');
    const { food, score } = preferredFood(safe, progress);
    // Equivalent route scores can differ by rounding in the visit weights.
    if (stock && score - stock.score <= 1e-9) return wait('已有库存适合本趟出游');
    return { action: 'buy', foodId: food.id, count: count - food.count, cost: cost(food), remaining: food.order.remaining, city: food.destination,
      ...(betterRoute && { betterRoute: true }),
      reason: `用 ${cost(food)} 金币补充 ${count - food.count} 份${food.name}，优先探索${food.destination}` };
  }
  if (!stock) return supply();
  if (betterRoute) {
    const plan = supply();
    if (plan.action) return plan;
  }
  const { food, route, missing, visits } = stock;
  const dog = chooseDog(dogs, toy, panel.level, record.lastDog, record.policy.dogPriority);
  const secret = toy?.id === 70110000;
  const city = secret ? cities[hidden] : food.destination;
  const goal = preferred ? '按库存优先级选食物'
    : secret ? '用绣花探索秘密地点'
    : progress?.visits && !visits ? `优先探索尚未到访的${city}`
      : progress?.album?.known && missing ? `${city}还缺 ${missing} 张相关明信片` : `用现有食物探索${city}`;
  return { action: 'start', city, dogId: dog.id, foodId: food.id, toyId: toy?.id || 0, count,
    reason: `${goal}，派${dog.name}带上${food.name}${toy ? `和${toy.name}` : ''}` };
}

module.exports = { routes, smartPlan, preferredDog, guestPlan, affordsGold, mapOf, albumOf, passOf, travelPass, rewardsAt };
