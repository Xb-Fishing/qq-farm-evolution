'use strict';

const { getItemById } = require('../config/gameConfig');
const { eventNames } = require('./pet-travel-guide');
const { fingerprint, isInt } = require('./feature-journal');
const { quantity, uint } = require('./pet-travel-season');

// City preferences, not guaranteed destinations. Prices are checked against
// the current travel supplies before offering a manual gold purchase.
const cities = { 4010101: '成都', 4010102: '都江堰', 4010201: '自贡', 4010202: '宜宾', 4010301: '广元',
  4010302: '南充', 4010401: '绵阳', 4010402: '康定', 4010501: '稻城', 4010502: '攀枝花', 4010601: '熊猫基地' };
const foods = [
  [8010011, '宠物香肠', 4010101, 30001], [8010014, '麻婆豆腐', 4010102],
  [8010021, '红薯干', 4010201, 30005], [8010024, '钵钵鸡', 4010202],
  [8010031, '大鸡腿', 4010301, 30009], [8010034, '张飞牛肉', 4010302],
  [8010041, '奶酪', 4010401, 30013], [8010044, '担担面', 4010402],
  [8010051, '肉干', 4010501, 30017], [8010054, '回锅肉', 4010502],
];
const toys = [[70110001, '茶杯'], [70110003, '小铜锅'], [70110004, '麻将'], [70110008, '火把'], [70110000, '绣花']];
const breeds = {
  90001: ['田园犬', '导航仪'], 90002: ['牧羊犬', '长见识'], 90003: ['斑点狗', '导航仪'],
  90011: ['柯基', '长见识'], 90021: ['护主犬', '导航仪 · 不白来'], 90031: ['比熊犬', '长见识 · 伴手礼'],
};
const time = value => {
  const n = Number(value);
  return isInt(n, 1) ? n > 1000000000000 ? Math.floor(n / 1000) : n : 0;
};
const text = (value, max = 60) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const dogName = id => breeds[id]?.[0] || getItemById(id)?.name || '宠物犬';
const noDiscount = new Set(['-62135596800', '-62135596800000']);
const milliseconds = n => n >= 1_000_000_000_000;
const supplySeconds = n => milliseconds(n) ? n / 1000 : n;

function supplyPrice(offer, now) {
  const base = uint(offer.price);
  const discount = uint(offer.discount === undefined ? 0 : offer.discount);
  const expires = uint(offer.ends === undefined ? 0 : offer.ends);
  if (!base || discount === null || expires === null || (expires && supplySeconds(expires) <= now + 60)) return null;
  const rawStart = offer.discountStarts;
  const rawEnd = offer.discountEnds;
  if (['number', 'string'].includes(typeof rawStart) && ['number', 'string'].includes(typeof rawEnd)
    && noDiscount.has(String(rawStart)) && String(rawStart) === String(rawEnd)) return base;
  const start = uint(rawStart === undefined ? 0 : rawStart);
  const end = uint(rawEnd === undefined ? 0 : rawEnd);
  if (start === 0 && end === 0) return discount === 0 ? base : null;
  if (start === null || !end || !discount || discount > base || start >= end
    || (start && milliseconds(start) !== milliseconds(end)) || supplySeconds(end) <= now + 60) return null;
  const begins = supplySeconds(start);
  if (begins > now) return begins > now + 60 ? base : null;
  return discount;
}

function items(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.flatMap(row => {
    const id = uint(row?.id);
    const count = quantity(row?.count);
    if (!id || !count || count === '0') return [];
    return [{ id, count, name: getItemById(id)?.name || '未知物品' }];
  });
}

function diaryRewards(entry) {
  if (entry.rewards) return items(entry.rewards);
  return (entry.awards || []).flatMap(bytes => {
    const { type } = require('./shop-travel-rpc');
    try {
      // Older stacks store the quantity as a varint. Current diaries nest reward items.
      const reader = require('protobufjs').Reader.create(bytes);
      while (reader.pos < reader.len) {
        const tag = reader.uint32();
        if ((tag >>> 3) === 2) {
          if ((tag & 7) === 0) return items([type('DiaryItem').decode(bytes)]);
          if ((tag & 7) === 2) return items(type('RewardBundle').decode(bytes).items.map(row => row.item));
          return [];
        }
        reader.skipType(tag & 7);
      }
    } catch { /* Unknown reward encoding does not invalidate the rest of the diary. */ }
    return [];
  });
}

function diaries(reply) {
  if (!Array.isArray(reply?.entries) || reply.entries.some(row => !row || typeof row !== 'object' || Array.isArray(row)))
    throw new Error('游历日记内容不完整，请稍后再读');
  return reply.entries.slice(0, 50).map(entry => ({
    title: text(entry.title), body: text(entry.content, 3000).replace(/<\/?(?:b|color|size|i)(?:=[^<>]*)?>/gi, ''),
    place: text(entry.city) || cities[entry.cityId] || text(entry.place),
    weather: text(entry.weather), date: text(entry.date), created: time(entry.created),
    dog: text(entry.dog) || (Number(entry.dogId) > 0 ? dogName(Number(entry.dogId)) : ''),
    companion: text(entry.companion), companionPlace: text(entry.companionSite) || text(entry.place),
    events: eventNames(entry.events), rewards: diaryRewards(entry),
  }));
}

function countInventory(rows, id, now) {
  let count = 0;
  for (const row of rows || []) {
    if (uint(row.id) !== id || row.is_locked || row.locked || String(row.expire_time) === '-1') continue;
    const expiry = uint(row.expire_time ?? 0);
    if (expiry === null) throw new Error('游历行囊有效期异常');
    if (expiry && time(expiry) <= now + 30) continue;
    const n = uint(row.count);
    if (!isInt(n) || !isInt(count + n)) throw new Error('游历行囊数量异常');
    count += n;
  }
  return count;
}

// 只以已有的食物和金币商品配对报价。同种食物有其他货品时不能遮住已核货品，
// 同一商品重复、指向不同食物或费用不明时仍禁止购买。
function supplyFor(rows, id, goods, now) {
  const sameFood = rows.filter(row => uint(row?.food) === id);
  const matching = goods ? rows.filter(row => uint(row?.goods) === goods) : [];
  const offer = matching.length === 1 && uint(matching[0].food) === id ? matching[0] : null;
  const isOpen = row => row.unlocked === true || uint(row.unlocked) === 1;
  const unlocked = offer ? isOpen(offer) : sameFood.every(isOpen);
  const unavailable = { unlocked, order: null };
  if (!offer || !unlocked || uint(offer.amount === undefined ? 1 : offer.amount) !== 1) return unavailable;
  const limit = uint(offer.limit === undefined ? 0 : offer.limit);
  const bought = uint(offer.bought === undefined ? 0 : offer.bought);
  if ([limit, bought].includes(null)) return unavailable;
  const price = supplyPrice(offer, now);
  const remaining = limit ? limit - bought : 99;
  if (!isInt(remaining, 1)) return unavailable;
  if (!isInt(price, 1, 10000)) return unavailable;
  return { unlocked, order: { goods, price, remaining } };
}

function guardId(reply) {
  if (!reply || (!Object.hasOwn(reply, 'current') && !reply.dogs?.some(row => Number(row.id) > 0))) return null;
  const id = Number(reply.current ?? 0);
  return isInt(id) ? id : null;
}

function snapshot(data, now, guard) {
  if (!Array.isArray(data?.inventory) || !data?.trip || !Array.isArray(data.trip.owned) || !Array.isArray(data.trip.roster))
    throw new Error('游历尚未开放或宠物名单不完整');
  const trip = data.trip;
  const preparing = trip.roster.find(row => Number(row.state) === 1);
  const start = time(trip.start) || time(trip.departing);
  const end = time(trip.end);
  const traveling = trip.roster.find(d => Number(d.state) === 2);
  const travelingId = Number(traveling?.dog || preparing?.dog) || 0;
  const tripDog = travelingId || uint(data.luggage?.dog);
  const arrival = [...(data.pending?.cities || []), ...(data.pending?.hidden || [])];
  const stops = (arrival.length ? arrival.map(city => ({ city, end })) : data.settlement?.stops || []).map(row => ({
    id: Number(row.city), name: cities[row.city] || '旅途驿站', end: time(row.end),
  })).filter(row => isInt(row.id, 1));
  const serial = quantity(data.serial) || '0';
  const activeTrip = serial !== '0';
  // Solo returns can have just the packed value 03 in settlement field 3.
  // Other diary red dots are not arrival evidence. Some older replies carry
  // explicit cities or rewards without sending a serial.
  const diary = data.settlement?.diaries;
  const eventOnly = data.pending?.events?.length || (diary?.length === 1 && diary[0] === 3);
  // The atlas can retain markers from a previous trip while the server
  // already supplies the new trip's itemized payout, even with both clocks
  // omitted. Only a positive item is stronger evidence than those flags.
  const pendingRewards = items((data.pending?.rewards || []).flatMap(group => group.items?.map(row => row.item) || []));
  const contents = arrival.length > 0 || pendingRewards.length > 0;
  const settled = !pendingRewards.length && (!!data.settlement?.marker?.length || (!activeTrip && (!contents || data.serial != null)));
  const onRoad = !!traveling || end > now || (activeTrip && end > 0 && end <= start);
  const hasSettlement = !settled && !preparing && !onRoad && (contents || (activeTrip && !!eventOnly));
  const awaiting = trip.roster.some(d => Number(d.state) === 3) && activeTrip && start > 0;
  const settlement = !onRoad && !preparing && !settled && (hasSettlement || awaiting || stops.length > 0);
  const dogs = trip.owned.filter(d => isInt(Number(d.dog), 1)).map(d => {
    const id = Number(d.dog);
    const rest = time(d.until);
    const rows = trip.roster.filter(row => Number(row.dog) === id);
    const code = Number(rows[0]?.state ?? 0);
    const ambiguous = rows.length > 1 || ![0, 1, 2, 3, 4].includes(code);
    const state = ambiguous ? 'unknown' : id === guard ? 'guard' : code === 2 || code === 1 ? 'away'
      : code === 3 || code === 4 || rest > now ? 'rest' : guard == null ? 'unknown' : 'idle';
    return { id, name: dogName(id), skill: breeds[id]?.[1] || '', state, rest,
      ...(id === guard && { canLeave: !ambiguous && !code && rest <= now && id !== travelingId }) };
  });
  if (new Set(dogs.map(d => d.id)).size !== dogs.length) throw new Error('游历宠物名单异常');
  const stock = id => countInventory(data.inventory, id, now);
  const provisions = foods.map(([id, name, city, goods]) => ({
    id, name, count: stock(id), city, destination: cities[city], goldSupply: !!goods, ...supplyFor(data.supplies ?? [], id, goods, now),
  }));
  const letters = (data.letters || []).map(row => ({
    key: fingerprint([String(row.uid), String(row.id), time(row.created), Number(row.dog), time(row.start)]),
    ref: String(row.uid ?? 0),
    dog: dogName(Number(row.dog)),
    ready: /^[1-9]\d{0,18}$/.test(String(row.uid)), created: time(row.created), rewards: items(row.rewards),
  }));
  const stage = preparing ? 'preparing' : onRoad ? 'traveling' : settlement ? 'settle' : !settled && start > 0 ? 'returning' : 'home';
  const partners = (data.companions || []).flatMap(row => {
    const id = quantity(row.gid ?? row.uid);
    return id && id !== '0' ? [fingerprint(id)] : [];
  });
  const state = {
    unread: {
      diary: Boolean(data.settlement?.diaries?.length), party: data.settlement?.unreadInvite === true,
      atlas: Boolean(data.settlement?.marker?.length || data.settlement?.stops?.length),
      trip: data.settlement?.unreadLetter === true || letters.some(l => l.ready),
    },
    hasSettlement, starter: data.starter?.pending === true,
    starterItems: items(data.starter?.items),
    pendingRewards,
    now, stage, start, end, preparedAt: preparing ? time(trip.returning) : 0, travelingId, travelingName: travelingId ? dogName(travelingId) : '',
    level: Number(data.progress?.level || 0), exp: String(data.progress?.exp ?? '0'),
    guardKnown: guard != null, dogs, foods: provisions, toys: toys.map(([id, name]) => ({ id, name, count: stock(id) })),
    luggage: items([data.luggage?.food, data.luggage?.toy]), letters, stops,
    companions: (data.companions || []).flatMap(row => Number(row.gid ?? row.uid) > 0 ? [text(row.nickname) || '同行好友'] : []),
    settlementKey: settlement ? fingerprint([serial, start, end, stops]) : '',
    letterKey: fingerprint(letters.filter(row => row.ready).map(row => row.key).sort()),
  };
  // Identity fields are for receipts and stale-panel protection, never for DTOs.
  Object.defineProperty(state, 'tripProof', { value: {
    serial: quantity(data.serial), partners, key: fingerprint([serial, start]),
    currentLetters: letters.filter((_, i) => start > 0 && time(uint(data.letters[i].start)) === start
      && tripDog && uint(data.letters[i].dog) === tripDog).map(row => row.key),
    token: data.inviteToken ? fingerprint(data.inviteToken) : '',
  } });
  return state;
}

function traveler(input, state) {
  if (state.stage !== 'home') throw new Error('请先等待宠物归家并完成结算');
  if (!state.guardKnown) throw new Error('暂时无法核对守卫犬，请稍后刷新');
  const dog = state.dogs.find(row => row.id === input.dogId && row.state === 'idle');
  if (!dog) throw new Error('这只宠物正在守卫、游历或休息，请选择空闲宠物');
  return dog.id;
}

// A rotation made for a solo departure needs the same supplies as the
// departure itself. An invitation never calls this helper to select luggage.
function personalSupplies(policy, panel) {
  const count = policy.smart ? policy.smartCount ?? 1 : policy.count;
  const choice = policy.smart ? policy.smartToyId ?? 'auto' : policy.toyId;
  const requested = choice && choice !== 'auto' ? panel.toys?.find(toy => toy.id === choice) : undefined;
  const missingToy = !!choice && choice !== 'auto' && !requested?.count;
  const options = panel.foods.filter(food => food.unlocked && food.count >= count
    && (policy.smart || !policy.foodId || food.id === policy.foodId));
  return { count, options, choice, requested, missingToy };
}

function loadout(input, state) {
  const dog = traveler(input, state);
  const food = state.foods.find(row => row.id === input.foodId);
  if (!food?.unlocked || !isInt(input.count, 1, 9) || food.count < input.count) throw new Error('请选择行囊中已有的食物，每次可带 1 至 9 份');
  const toy = state.toys.find(row => row.id === input.toyId && row.count > 0);
  if (input.toyId !== 0 && !toy) throw new Error('玩具数量不足，请重新选择');
  return { dog, food: { id: food.id, count: input.count }, ...(toy && { toy: { id: toy.id, count: 1 } }) };
}

module.exports = { items, diaries, guardId, snapshot, traveler, personalSupplies, loadout, foods, toys, cities };
