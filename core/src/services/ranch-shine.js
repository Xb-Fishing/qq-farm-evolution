'use strict';

// Isolated under the ranch codec. Instance ids stay decimal strings end to end.
const SCHEMA = `
message BreedingQuota {
  int32 pine_used = 1; int32 pine_max = 2; int32 coupon_used = 3; int32 coupon_max = 4;
  int32 coupon_price = 5; int64 reset_at = 6; int32 level = 9;
}
message OpenLabQuery { int64 instance_id = 1; }
message OpenLabReply { FacilityInfo facility = 1; }
message LabQuery {}
message LabReply { repeated BreedingQuota quotas = 1; }
message BreedQuery { int64 animal_id = 1; }
message BreedReply { repeated Item obtained = 2; BreedingQuota quota = 3; }
message OrnamentColor { int32 id = 1; int32 score = 2; int32 tier = 3; }
message OrnamentGlow { int32 active = 1; OrnamentColor color = 2; }
message OrnamentAnimal { int64 product = 1; int64 breed = 2; OrnamentGlow glow = 7; int32 weight = 8; int64 cub = 9; }
message OrnamentDetail { repeated OrnamentAnimal animals = 2; }
message OrnamentProduct { int64 id = 1; int64 uid = 6; OrnamentDetail detail = 11; }
message OrnamentBox { repeated OrnamentProduct items = 1; }
message Ornament { int32 slot = 3; int64 uid = 4; int64 item = 5; int64 placed_at_ms = 6; bytes production = 8; OrnamentBox box = 10; }
message OrnamentEffect { int32 color = 1; int32 count = 3; int32 value = 7; }
message Exhibit { int32 kind = 1; repeated Ornament pieces = 2; repeated OrnamentEffect effects = 3; }
message ExhibitQuery { int32 kind = 2; }
message ExhibitReply { repeated Exhibit exhibits = 1; }
message DisplayQuery { int64 uid = 1; int32 kind = 2; }
message DisplayReply { repeated Ornament pieces = 1; repeated Exhibit exhibits = 2; }
`;
const route = (service, method, request, reply, writing) => ({ service, method, request, reply, writing });
const lab = 'gamepb.ranchlabpb.RanchLabService';
const decor = 'gamepb.ranchdecorpb.RanchDecorService';
const ROUTES = {
  activateLab: route('gamepb.homesteadpb.HomesteadService', 'ActivateFacility', 'OpenLabQuery', 'OpenLabReply', true),
  lab: route(lab, 'GetLabInfo', 'LabQuery', 'LabReply', false),
  research: route(lab, 'ResearchAnimal', 'BreedQuery', 'BreedReply', true),
  exhibit: route(decor, 'GetRanchDecorPanel', 'ExhibitQuery', 'ExhibitReply', false),
  displayShine: route(decor, 'PlaceDecor', 'DisplayQuery', 'DisplayReply', true),
};
const breeds = [
  ['60002', '67002', '鸭', 1080], ['60003', '67003', '鹅', 2712],
  ['60004', '67004', '兔子', 4068], ['60005', '67005', '火鸡', 5640],
].map(([animalId, itemId, name, tickets]) => ({ animalId, itemId, name, tickets }));
const cubImage = breed => breed ? require('../config/gameConfig').getItemImageById(breed.itemId) : '';
const byCub = id => breeds.find(row => row.itemId === String(id));
const effects = ['', '金券收益', '牧场经验', '生长提速', '产物数量', '变异概率'];
const colors = ['', '黄金', '紫晶', '蓝晶', '白晶', '黑晶'];
const tiers = ['', '微光', '流光', '耀光', '璀璨', '极曜'];
const uid = n => /^[1-9]\d{0,18}$/.test(String(n)) && BigInt(n) <= 9223372036854775807n;
const integer = n => Number.isSafeInteger(n) && n >= 0;
// Qualifying by level is enough to read the quota. Spending also requires
// the server-side building activation, even when a full quota was returned.
const active = level => Number.isInteger(level) && level >= 26;

function building(raw) {
  const labs = raw?.cells?.facilities?.filter(f => f.module_type === 10 && String(f.facility_id) === '8001001');
  const row = labs?.length === 1 && labs[0];
  return row && uid(row.instance_id) ? row : null;
}

function quota(info, now) {
  if (!info || ![info.pine_used, info.pine_max, info.coupon_used, info.coupon_max].every(integer)
      || info.pine_max < 1 || info.pine_used > info.pine_max || info.coupon_used > info.coupon_max) return null;
  const epoch = Number(info.reset_at);
  const resetAt = epoch < 100000000000 ? epoch * 1000 : epoch;
  if (!integer(resetAt) || resetAt <= now) return null;
  return { pine: info.pine_max - info.pine_used, pineTotal: info.pine_max, coupons: info.coupon_max - info.coupon_used,
    couponPrice: integer(info.coupon_price) && info.coupon_price > 0 ? info.coupon_price : null, resetAt };
}

function placedTime(row) {
  const stamp = Number(row.placed_at_ms);
  if (!row.slot || !integer(stamp)) return null;
  const ms = stamp < 1e11 ? stamp * 1000 : stamp;
  return ms >= Date.UTC(2026, 11, 17, 16) && ms < Date.UTC(2100, 0, 1) ? ms : null;
}

// Production belongs to one placed ornament. It is neither an inventory
// balance nor a receipt. An unfamiliar timer must not hide the decoration.
function displayProduction(row, now) {
  const start = placedTime(row);
  const bytes = row.production;
  if (!start || !integer(now) || !(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 64) return null;
  try {
    const reader = require('protobufjs/minimal').Reader.create(bytes);
    const values = new Map();
    while (reader.pos < reader.len) {
      const tag = reader.uint32();
      if (![8, 16, 24, 32].includes(tag) || values.has(tag)) return null;
      const value = Number(reader.uint64().toString());
      if (!integer(value)) return null;
      values.set(tag, value);
    }
    const count = values.get(8) ?? 0;
    const bound = values.get(16);
    const stamp = values.get(24);
    const interval = values.get(32);
    if (!integer(bound) || bound < 2 || bound > 24 || count > bound || ![14400, 14400000].includes(interval))
      return null;
    const intervalMs = 14400000;
    if (!stamp) return count === bound ? { count, nextAt: null, intervalMs } : null;
    const nextAt = stamp < 1e11 ? stamp * 1000 : stamp;
    if (!integer(nextAt) || start > now + 60000 || nextAt <= start || nextAt > now + intervalMs + 60000
      || nextAt < now - 60000) return null;
    return { count, nextAt, intervalMs };
  } catch {
    return null;
  }
}

function exhibit(data, now) {
  // The request selects the decor tab (1), which serves the shine panel (3).
  const panels = data?.exhibits?.filter(x => x.kind === 3);
  if (panels?.length !== 1) return null;
  const panel = panels[0];
  const entries = [], seen = new Set(), slots = new Set();
  for (const row of panel.pieces) {
    if ((!row.slot && !uid(row.uid)) || (uid(row.uid) && seen.has(String(row.uid))) || !integer(row.slot)
      || row.slot > 3 || (row.slot && slots.has(row.slot))) return null;
    if (uid(row.uid)) seen.add(String(row.uid));
    if (row.slot) slots.add(row.slot);
    const animal = row.box?.items?.[0]?.detail?.animals?.[0];
    const color = animal?.glow?.color;
    const cub = byCub(animal?.cub);
    const species = breeds.find(b => b.animalId === String(animal?.breed));
    const breed = cub || species;
    const known = !!(breed && uid(row.item) && !(cub && species && cub !== species)
      && row.box.items.length === 1 && row.box.items[0].detail.animals.length === 1
      && effects[color?.id] && integer(color.score) && integer(color.tier));
    const production = known && displayProduction(row, now);
    entries.push({ ...(production && { production }), uid: uid(row.uid) ? String(row.uid) : '', itemId: String(row.item), slot: row.slot, name: breed ? '闪耀' + breed.name : '闪耀动物',
      animalId: breed?.animalId || '', image: cubImage(breed), placedAt: placedTime(row),
      colorName: colors[color?.id] || '', tierName: tiers[color?.tier] || '',
      effect: effects[color?.id] || '', color: color?.id || 0, score: color?.score || 0, tier: color?.tier || 0, known });
  }
  // The panel and automation must select from the same ordered set, without
  // moving occupied slots or reordering the inventory as shown to the user.
  const available = entries.filter(row => !row.slot && row.known)
    .sort((a, b) => b.score - a.score || b.tier - a.tier || a.uid.localeCompare(b.uid));
  return { entries, available, used: slots.size, limit: 3,
    effects: panel.effects.filter(row => effects[row.color] && row.count > 0)
      .map(row => ({ name: effects[row.color], value: row.value, count: row.count })) };
}

function siteStatus(raw, lab, now) {
  const ids = new Set((lab?.occupied_cell_ids || []).map(String));
  const occupied = raw?.cells?.cells?.filter(cell => ids.has(String(cell.cell_id))
    || lab && String(cell.occupied_by) === String(lab.instance_id)) || [];
  if (!occupied.length) return null;
  const time = Number(occupied.find(c => Number(c.unlock_end_time) > 0)?.unlock_end_time || 0);
  const readyAt = time < 100000000000 ? time * 1000 : time;
  return { tiles: occupied.length, requirements: occupied.some(cell => cell.unlock_need?.length > 0),
    unlocking: readyAt > now, readyAt: readyAt || null, statuses: [...new Set(occupied.map(cell => cell.status))] };
}

function summarize(raw, level, now, balance) {
  if (!active(level)) return { unlocked: false };
  const lab = building(raw);
  if (lab?.state !== 1) return { unlocked: false,
    activation: lab?.state === 3 ? String(lab.instance_id) : null, eligible: true, site: siteStatus(raw, lab, now) };
  const remaining = raw.lab?.quotas?.length === 1 ? quota(raw.lab.quotas[0], now) : null;
  const display = exhibit(raw.exhibit, now);
  const funds = id => BigInt(balance(raw.bag, id, now).available);
  const source = remaining?.pine ? '1008' : remaining?.coupons && remaining.couponPrice ? '1002' : null;
  const price = source === '1008' ? 1000 : remaining?.couponPrice;
  const tickets = funds('1007');
  const materials = source ? funds(source) : 0n;
  const animals = breeds.map(row => {
    const missing = [];
    if (source && materials < BigInt(price))
      missing.push({ name: source === '1008' ? '松果' : '点券', count: Number(BigInt(price) - materials) });
    if (source && tickets < BigInt(row.tickets))
      missing.push({ name: '金券', count: Number(BigInt(row.tickets) - tickets) });
    return { ...row, image: cubImage(row), source, price: source ? price : null, missing, affordable: !!source && !missing.length };
  });
  return { unlocked: true, remaining, display, animals, gifts: balance(raw.bag, '300001', now).available };
}

// 来源只由放养回执和实扣库存共同确认。服务端的变异类型保持原值。
function markCub(animal, sources) {
  if (!Array.isArray(sources) || ![0, 2].includes(animal.mutation?.mutation_type)) return;
  const source = sources.find(row => row.id === animal.id && row.ranchId === animal.ranchId
    && row.animalId === animal.animalId && row.slot === animal.slot
    && (!animal.growReadyAtMs || !row.growReadyAtMs || row.growReadyAtMs === animal.growReadyAtMs));
  const breed = byCub(source?.itemId);
  if (breed && breed.animalId === animal.animalId) {
    animal.shineCubId = breed.itemId;
    animal.name = '闪耀' + breed.name;
    return source;
  }
}
function observePlacements(data, snapshot, owner, placement) {
  if (!Array.isArray(snapshot?.animals) || !owner || (!placement && !data.shinePlacements)) return;
  const saved = Array.isArray(data.shinePlacements) ? data.shinePlacements : [];
  const own = saved.filter(row => row?.owner === owner);
  const kept = saved.filter(row => row?.owner && row.owner !== owner);
  const breed = byCub(placement?.itemId);
  for (const { id, ranchId, animalId, slot, growReadyAtMs } of snapshot.animals) {
    if (breed && placement.ranchId === ranchId && placement.ids.includes(String(id))
      && breed.animalId === animalId && slot > 0)
      own.push({ owner, id, ranchId, animalId, slot, growReadyAtMs, itemId: breed.itemId });
  }
  for (const animal of snapshot.animals) {
    const source = markCub(animal, own);
    if (source) kept.push(source);
  }
  if (kept.length) data.shinePlacements = kept.slice(-32);
  else delete data.shinePlacements;
}

// Replies can include account-specific text. Expose only a fixed category
// and the numeric business error, never the raw transport message.
function refusal(failure, code) {
  const text = typeof failure?.message === 'string' ? failure.message.slice(0, 360) : '';
  const categories = [
    [/货架|shel(?:f|ves)/i, '请先收取货架上的产物'],
    [/版本|version/i, '客户端版本不满足要求'],
    [/等级|level/i, '牧场等级未满足要求'],
    [/区域|地块|土地|region|cell/i, '请检查设施所在区域的解锁状态'],
    [/未开启|未开放|not open|not enabled/i, '当前功能尚未开放'],
    [/已激活|已启用|already active/i, '设施已启用，请刷新牧场'],
    [/未激活|未启用|not active/i, '设施未启用'],
    [/余额|不足|not enough/i, '材料或可用额度不足'],
    [/次数|limit/i, '已触发次数限制'],
    [/不存在|not found/i, '目标设施或物品不存在'],
    [/未解锁|锁定|locked/i, '解锁条件尚未满足'],
    [/参数|param/i, '操作参数与当前玩法不符'],
    [/条件|condition/i, '当前操作条件未满足'],
  ];
  const reason = categories.find(([pattern]) => pattern.test(text))?.[1] || '牧场已拒绝本次操作';
  return reason + '（游戏错误码 ' + code + '）';
}

function prepare(plan, input, state, itemDto, fail) {
  const data = state.shine;
  if (plan.action === 'activateLab') {
    if (!data?.activation || data.activation !== input.facilityId)
      fail('RANCH_STATE_CHANGED', '培育所已经启用或开启条件已变化');
    plan.payload = { instance_id: data.activation };
    plan.shineTerms = { activation: data.activation };
    return;
  }
  if (!data?.unlocked) fail('RANCH_STATE_CHANGED', '牧场 26 级并启用培育所后可使用');
  if (plan.action === 'research') {
    const row = data.animals.find(x => x.animalId === String(input.animalId));
    if (!row?.source || row.source !== input.source || !row.affordable)
      fail('RANCH_STATE_CHANGED', '培育次数、支付方式或材料余额已变化');
    if (row.source === '1002' && input.allowCoupons !== true)
      fail('INVALID_ARGUMENT', '额外次数需要单独确认点券费用');
    plan.label = '培育闪耀' + row.name + '幼崽';
    plan.payload = { animal_id: row.animalId };
    plan.costItems = [itemDto({ id: row.source, count: row.price }), itemDto({ id: '1007', count: row.tickets })];
    plan.expectedRewards = [itemDto({ id: row.itemId, count: 1 })];
    plan.shineTerms = { remaining: data.remaining, source: row.source };
  } else {
    const panel = data.display;
    const target = panel?.available.find(row => row.uid === input.uid);
    if (!target || panel.used >= panel.limit) fail('RANCH_STATE_CHANGED', '此装扮不可用或展示位已满');
    plan.label = '放置' + target.name + ' · ' + target.effect;
    plan.payload = { uid: target.uid, kind: 1 };
    const previous = panel.entries.filter(x => x.slot).sort((a, b) => a.slot - b.slot);
    plan.shineTerms = { target, used: panel.used, previous };
  }
}

function verify(plan, reply, after, now, sameItems, unknown) {
  if (!after) unknown('请先核对培育所最新进度');
  if (plan.action === 'activateLab') {
    const ready = row => row?.state === 1 && row.module_type === 10 && String(row.facility_id) === '8001001'
      && String(row.instance_id) === plan.shineTerms.activation;
    if (!ready(reply.facility) || !ready(building(after))) unknown('启用回执与培育所不一致');
    return [];
  }
  if (plan.action === 'research') {
    const old = plan.shineTerms.remaining;
    const ack = quota(reply.quota, now);
    const current = after.lab?.quotas?.length === 1 && quota(after.lab.quotas[0], now);
    const pine = plan.shineTerms.source === '1008';
    if (!sameItems(reply.obtained, plan.expectedRewards) || ![ack, current].every(q => q && q.resetAt === old.resetAt
      && q.pine === old.pine - Number(pine) && q.coupons === old.coupons - Number(!pine)))
      unknown('培育次数或闪耀幼崽到账与本次选择不符');
    return reply.obtained;
  }
  const panel = exhibit(after.exhibit);
  const target = plan.shineTerms.target;
  // Some placed items lose their bag uid. The other placements and the new slot
  // must still agree across the original choice, the receipt and the fresh panel.
  const previous = plan.shineTerms.previous;
  const sameDecor = (a, b) => a && b && a.itemId === b.itemId && a.animalId === b.animalId
    && a.color === b.color && a.score === b.score && a.tier === b.tier;
  const matches = row => row.known && row.slot > 0 && !previous.some(old => old.slot === row.slot)
    && sameDecor(row, target) && (!row.uid || row.uid === target.uid);
  if (!target?.known || !Array.isArray(previous)) unknown('请按最新展示信息核对装扮');
  const placed = panel?.entries.filter(matches);
  if (placed?.length !== 1 || panel.used !== plan.shineTerms.used + 1
    || panel.entries.some(row => !row.slot && row.uid === target.uid)
    || previous.some(old => !panel.entries.some(row => row.slot === old.slot && sameDecor(row, old))))
    unknown('装扮位置和实例尚未全部匹配');
  const slot = placed[0].slot;
  const pieces = reply.pieces || [];
  const updated = reply.exhibits?.length ? exhibit(reply) : null;
  const panelMatches = updated && updated.entries.some(row => row.slot === slot && matches(row))
    && !updated.entries.some(row => !row.slot && row.uid === target.uid);
  const receipts = pieces.filter(row => row.slot === slot);
  const piece = receipts.length === 1 && receipts[0];
  const pieceMatches = piece && piece.slot === slot && (!uid(piece.uid) || String(piece.uid) === target.uid)
    && (!uid(piece.item) || String(piece.item) === target.itemId);
  const completePiece = pieceMatches && exhibit({ exhibits: [{ kind: 3, pieces: [piece], effects: [] }] })?.entries[0];
  if ((reply.exhibits?.length && !panelMatches) || (pieces.length && !pieceMatches)
    || pieces.some(row => row.slot !== slot && (!previous.some(old => old.slot === row.slot
      && (!uid(row.item) || String(row.item) === old.itemId)) || String(row.uid) === target.uid))
    || (piece?.box?.items?.length && (!completePiece?.known || !matches(completePiece)))
    || !(panelMatches || (pieceMatches && (String(piece.uid) === target.uid || (completePiece && matches(completePiece))))))
    unknown('装扮回执和最新展示位不一致');
  return [];
}

// 等待已可收的货架腾空。仍有其他空位时允许放养。
function openSlots(ranch) {
  const occupied = new Set((ranch.animals || []).map(a => a.slot));
  const ready = new Set((ranch.shelves || []).filter(s => s.canCollect && s.slot > 0 && !occupied.has(s.slot)).map(s => s.slot));
  return Math.max(0, ranch.capacity - ranch.count - ready.size);
}

function stockStage(state, breed) {
  if (state.animals.some(row => row.animalId === breed.animalId
    && (row.shineCubId === breed.itemId || row.mutation?.mutation_type === 2))) return 'raising';
  return state.cubs.some(row => row.id === breed.itemId && BigInt(row.count) > 0n) ? 'cub' : 'missing';
}

// A cub, an animal and a decoration are successive stages of the same goal.
// Locked cubs count as owned, but the placement step must never use them.
function collection(state) {
  const display = state.shine?.display;
  if (!display || display.entries.some(row => !row.known)
    || state.facilities.some(f => (f.active && f.moduleType === 6 && !f.ranch)
      || (f.ranch && f.ranch.animals?.length !== f.ranch.count))) return null;
  const rows = breeds.map(breed => {
    const pieces = display.entries.filter(row => row.animalId === breed.animalId);
    const status = pieces.some(row => row.slot) ? 'placed' : pieces.length ? 'stored'
      : stockStage(state, breed);
    return { animalId: breed.animalId, name: breed.name, status };
  });
  return { rows, count: rows.filter(row => row.status !== 'missing').length };
}

// Recompute from the live wallet and the same per-day reservations used at dispatch.
function inspect(policy, state, action, usage = {}) {
  const selected = input => ({ selected: { action, input } });
  const data = state.shine;
  if (action === 'place') {
    const cub = state.cubs.find(row => row.shineCub && !row.locked && BigInt(row.count) > 0n);
    if (!cub) return { reason: 'shine_no_cub' };
    const rooms = state.facilities.filter(f => f.active && f.ranch?.husbandryType === cub.husbandryType
      && Number.isInteger(f.ranch.count) && f.ranch.count < f.ranch.capacity);
    const room = rooms.find(f => openSlots(f.ranch) > 0);
    if (!room) return { reason: rooms.length ? 'shine_shelf' : 'shine_full' };
    return selected({ ranchId: room.id, itemId: cub.id, count: 1 });
  }
  if (data?.activation && ['research', 'activateLab'].includes(action))
    return { selected: { action: 'activateLab', input: { facilityId: data.activation } } };
  if (!data?.unlocked || action === 'activateLab') return { reason: 'shine_locked' };
  if (action === 'displayShine') {
    const display = data.display;
    if (!display || display.used >= display.limit) return { reason: 'shine_slots' };
    const best = display.available.find(x => !policy.shineColor || x.color === policy.shineColor);
    return best ? selected({ uid: best.uid }) : { reason: 'shine_no_decor' };
  }
  if (!data.remaining || data.remaining.resetAt <= state.serverTime + 2500) return { reason: 'shine_refresh' };
  if (!data.remaining.pine && (!data.remaining.coupons || !policy.shineCouponLimit)) return { reason: 'shine_quota' };
  const collect = policy.shineCollectSet === true;
  const progress = collect ? collection(state) : null;
  if (collect && !progress) return { reason: 'shine_collection_unavailable' };
  if (progress && progress.count === progress.rows.length) return { reason: 'shine_complete' };
  const wallet = id => state.currencies.find(x => x.id === id)?.available;
  const canSpend = (id, amount, limit, reserve) => wallet(id) !== undefined && BigInt(wallet(id)) >= BigInt(amount) + BigInt(reserve)
    && BigInt(usage['research:' + id] || 0) + BigInt(amount) <= BigInt(limit);
  const rows = data.animals.filter(x => x.affordable && (!policy.shineAnimal || x.animalId === policy.shineAnimal)
    && (!progress || progress.rows.some(row => row.animalId === x.animalId && row.status === 'missing'))
    && canSpend('1007', x.tickets, policy.shineTicketLimit, policy.shineTicketReserve)
    && (x.source === '1008' ? canSpend(x.source, x.price, policy.shinePineLimit, policy.shinePineReserve)
      : x.source === '1002' && canSpend(x.source, x.price, policy.shineCouponLimit, 0)));
  // Fill gaps first, then favour the least expensive eligible breed.
  const owned = row => stockStage(state, row) !== 'missing';
  const pick = rows.sort((a, b) => Number(owned(a)) - Number(owned(b)) || a.tickets - b.tickets)[0];
  return pick ? selected({ animalId: pick.animalId, source: pick.source, allowCoupons: pick.source === '1002',
    ...(collect && { collectSet: true }) })
    : { reason: 'shine_budget' };
}

function allows(policy, state, plan, usage) {
  const selected = inspect(policy, state, plan.action, usage).selected?.input;
  if (!selected) return false;
  if (plan.action === 'activateLab') return selected.facilityId === plan.payload.instance_id
    && selected.facilityId === plan.shineTerms.activation && !plan.costItems.length;
  if (plan.action === 'place') return plan.count === 1 && plan.payload.items.length === 1
    && plan.payload.items[0].ranch_inst_id === selected.ranchId && plan.payload.items[0].shine_cub_item_id === selected.itemId
    && plan.costItems.length === 1 && plan.costItems[0].id === selected.itemId && plan.costItems[0].count === '1';
  if (plan.action === 'research' && !selected.animalId) return false;
  if (plan.action === 'displayShine') return selected.uid === plan.payload.uid && plan.payload.kind === 1 && !plan.costItems.length;
  const choice = state.shine.animals.find(x => x.animalId === selected.animalId);
  return selected.animalId === plan.payload.animal_id && plan.shineTerms?.source === selected.source && plan.costItems.length === 2
    && plan.costItems[0].id === choice.source && plan.costItems[0].count === String(choice.price)
    && plan.costItems[1].id === '1007' && plan.costItems[1].count === String(choice.tickets);
}

module.exports = { SCHEMA, ROUTES, active, byCub, breeds, summarize, collection, prepare, verify, inspect, allows, refusal, observePlacements, markCub, openSlots };
