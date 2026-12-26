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
message ShineGiftQuery { repeated int32 slots = 1 [packed = true]; }
message GiftSlotReceipt { int32 slot = 1; int32 count = 2; }
message ShineGiftReply { repeated Item rewards = 1; repeated Exhibit changes = 3; repeated GiftSlotReceipt collected = 4; }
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
  claimShineGift: route(decor, 'ClaimDecorRewards', 'ShineGiftQuery', 'ShineGiftReply', true),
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

// Type 102 records historical colors per product, even after an animal has
// left the display. It never establishes current ownership or gift production.
function album(book, animals, itemDto, fail) {
  if (book === null) return { unlocked: false };
  if (book?.type !== 102 || !Array.isArray(book.list)
    || ![book.total_progress, book.current_level, book.next_level_progress].every(integer))
    fail('RANCH_RESPONSE_MISMATCH', '当前牧场未返回闪耀图鉴');
  const byProduct = new Map(animals.map(row => [row.product_item?.id, row]));
  const seen = new Set();
  const entries = [];
  for (const row of book.list) {
    if (!row?.shine) continue;
    const id = row.fruit_id;
    if (!integer(id) || !id || seen.has(id) || !Array.isArray(row.shine.colors))
      fail('RANCH_RESPONSE_MISMATCH', '闪耀图鉴条目无法对应');
    seen.add(id);
    const found = new Map();
    for (const cell of row.shine.colors) {
      if (!colors[cell?.color] || found.has(cell.color) || ![cell.count, cell.score, cell.tier].every(integer))
        fail('RANCH_RESPONSE_MISMATCH', '闪耀图鉴的颜色或数量异常');
      found.set(cell.color, cell);
    }
    const animal = byProduct.get(id);
    const breed = breeds.find(species => species.animalId === String(animal?.id));
    const item = itemDto({ id: String(id), count: '1' });
    const shades = colors.slice(1).map((name, index) => {
      const color = index + 1;
      const cell = found.get(color);
      return { color, name, count: cell?.count || 0, score: cell?.score || 0, tier: tiers[cell?.tier] || '' };
    });
    const collected = shades.filter(shade => shade.count > 0).length;
    // The summary can differ from the returned history. Count only named
    // colours with positive counts. Reward eligibility uses separate level data.
    const summary = row.shine.collected_colors;
    const partial = summary && summary !== collected;
    entries.push({ id: String(id), name: animal?.name || item.name, image: cubImage(breed) || item.image || '',
      shades, collected, ...(partial && { partial: true,
        ...(integer(summary) && summary <= shades.length && { reportedCollected: summary }) }) });
  }
  return { unlocked: true, level: book.current_level, points: book.total_progress, next: book.next_level_progress,
    canClaim: book.has_claimable_reward === true, entries };
}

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
  return row.slot ? placementTime(row) : null;
}

function placementTime(row) {
  const stamp = Number(row.placed_at_ms);
  if (!integer(stamp)) return null;
  const ms = stamp < 1e11 ? stamp * 1000 : stamp;
  return ms >= Date.UTC(2026, 11, 17, 16) && ms < Date.UTC(2100, 0, 1) ? ms : null;
}

// Production belongs to one placed ornament. It is neither an inventory
// balance nor a receipt. An unfamiliar timer must not hide the decoration.
function displayProduction(row, now, start = placedTime(row), allowUndated = false, includeBound = false) {
  const bytes = row.production;
  if ((!start && !allowUndated) || !integer(now) || !(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 64) return null;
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
    const drop = { count, intervalMs, ...(includeBound && { bound }) };
    if (!stamp) return count === bound ? { ...drop, nextAt: null } : null;
    const nextAt = stamp < 1e11 ? stamp * 1000 : stamp;
    if (!integer(nextAt) || start > now + 60000 || nextAt <= start || nextAt > now + intervalMs + 60000
      || nextAt < now - 60000) return null;
    return { ...drop, nextAt };
  } catch {
    return null;
  }
}

const catalog = require('../gameConfig/RanchManual.json').animals;
const adultIds = new Map(catalog.map(row => [String(row.id), String(row.product_item?.id)]));

// Giant adults are separate products. Only join a documented adult to the
// matching cub and species, without extending the breeding catalogue.
const giantAdults = new Map();
const adultItems = new Map(require('../gameConfig/ItemInfo.json').filter(row => row.type === 106).map(row => [row.id, row]));
for (const animal of catalog) {
  if (!animal.giant_cub_item_id) continue;
  const giant = adultItems.get(2000000 + animal.giant_cub_item_id);
  const base = adultItems.get(animal.product_item?.id);
  if (base && giant?.name === `巨大${base.name}`)
    giantAdults.set(String(giant.id), { ...animal, name: giant.name });
}

function matchesGiantCub(giant, cub) {
  return [String(giant.cub_item_id), String(giant.giant_cub_item_id),
    breeds.find(b => b.animalId === String(giant.id))?.itemId].includes(String(cub));
}

// The inner ranch product carries src_item_id. A normal source can identify
// a giant only when both outer item fields, the species and its cub agree.
// Claims still require independent evidence for this placement.
function giantSource(row) {
  const giant = giantAdults.get(String(row.item));
  const product = row.box?.items?.[0];
  const animal = product?.detail?.animals?.[0];
  if (!giant || row.box?.items?.length !== 1 || String(product?.id) !== String(row.item)
    || product.detail?.animals?.length !== 1 || String(animal?.breed) !== String(giant.id)
    || !matchesGiantCub(giant, animal.cub) || String(animal.product) !== String(giant.product_item.id)) return;
  return String(animal.product);
}

function scoredColor(color) {
  return !!(effects[color?.id] && tiers[color.tier] && integer(color.score) && color.score > 0);
}

// The codec fills omitted numeric fields with zero.
function colorSummary(color) {
  return !!(effects[color?.id] && (color.tier ?? 0) === 0 && (color.score ?? 0) === 0);
}

function ornament(row, now) {
  const animal = row.box?.items?.[0]?.detail?.animals?.[0];
  const color = animal?.glow?.color;
  const cub = byCub(animal?.cub);
  const species = breeds.find(b => b.animalId === String(animal?.breed));
  const breed = cub || species;
  const product = row.box?.items?.[0];
  const known = !!(breed && adultIds.get(breed.animalId) === String(row.item)
    && (!uid(product?.id) || String(product.id) === String(row.item))
    && (!uid(animal.cub) || breed === cub) && (!uid(animal.breed) || breed === species)
    && row.box.items.length === 1 && row.box.items[0].detail.animals.length === 1
    && effects[color?.id] && integer(color.score) && integer(color.tier));
  const production = known && displayProduction(row, now);
  return { ...(production && { production }), uid: uid(row.uid) ? String(row.uid) : '', itemId: String(row.item), slot: row.slot, name: breed ? '闪耀' + breed.name : '闪耀动物',
    animalId: breed?.animalId || '', image: cubImage(breed), placedAt: placedTime(row),
    colorName: colors[color?.id] || '', tierName: tiers[color?.tier] || '',
    effect: effects[color?.id] || '', color: color?.id || 0, score: color?.score || 0, tier: color?.tier || 0, known };
}

// A display can hold three animals. The game assigns a fresh int32 ID on
// each placement, so its identifier can be much larger than its capacity.
const DISPLAY_CAPACITY = 3;
const decorId = id => integer(id) && id <= 0x7FFFFFFF;

// Keep gift evidence separate from ownership and placement.
function exhibitGift(row, entry, now) {
  const placedAt = entry.placedAt;
  if (!row.slot || !placedAt || placedAt > now) return null;

  const product = row.box?.items?.[0];
  const animal = product?.detail?.animals?.[0];
  const source = giantSource(row);
  const reportedAdults = [row.item, product?.id, source ? null : animal?.product].map(id => String(id ?? 0)).filter(id => id !== '0');
  const [itemId] = reportedAdults;
  const instances = [row.uid, product?.uid].filter(id => String(id ?? 0) !== '0');
  if (!itemId || reportedAdults.some(id => id !== itemId) || instances.some(id => !uid(id))) return null;
  const giant = giantAdults.get(itemId);
  let summary = false;
  if (giant) {
    const color = animal?.glow?.color;
    summary = colorSummary(color);
    if (row.box?.items?.length !== 1 || product.detail?.animals?.length !== 1
      || String(animal.breed) !== String(giant.id) || !matchesGiantCub(giant, animal.cub)
      || (!scoredColor(color) && (!summary || source))) return null;
  } else if (!entry.known) return null;

  const production = displayProduction(row, now, placedAt, false, true);
  return { ...entry, itemId, ...(source && { source }), giftVerified: !summary, giftSummary: summary, production,
    instance: instances.length ? String(instances[0]) : '' };
}

function exhibit(data, now) {
  // The request selects the decor tab (1), which serves the shine panel (3).
  const panels = data?.exhibits?.filter(x => x?.kind === 3);
  if (panels?.length !== 1) return null;
  const panel = panels[0];
  const entries = [], gifts = [], seen = new Set(), slots = new Set();
  if (!Array.isArray(panel.pieces)) return null;
  for (const row of panel.pieces) {
    if (!row) return null;
    if ((!row.slot && !uid(row.uid)) || (uid(row.uid) && seen.has(String(row.uid))) || !decorId(row.slot)
      || (row.slot && (slots.has(row.slot) || slots.size >= DISPLAY_CAPACITY))) return null;
    if (uid(row.uid)) seen.add(String(row.uid));
    if (row.slot) slots.add(row.slot);
    const nested = row.box?.items?.[0]?.uid;
    if (uid(nested) && uid(row.uid) && String(row.uid) !== String(nested)) return null;
    const entry = ornament(row, now);
    entries.push(entry);
    const gift = exhibitGift(row, entry, now);
    if (gift) gifts.push(gift);
  }
  // The panel and automation must select from the same ordered set, without
  // moving occupied slots or reordering the inventory as shown to the user.
  const available = entries.filter(row => !row.slot && row.known)
    .sort((a, b) => b.score - a.score || b.tier - a.tier || a.uid.localeCompare(b.uid));
  return { entries, gifts, available, used: slots.size, limit: DISPLAY_CAPACITY,
    effects: (panel.effects || []).filter(row => effects[row?.color] && row.count > 0)
      .map(row => ({ name: effects[row.color], value: row.value, count: row.count })) };
}

// The scene also carries its own copy of the display. Decode that optional
// field separately so an unknown decoration cannot break normal ranch reads.
function sceneDisplay(initial, codec) {
  if (!(initial instanceof Uint8Array) || initial.length > 512000) return null;
  try {
    const reader = require('protobufjs/minimal').Reader.create(initial);
    let display;
    while (reader.pos < reader.len) {
      const tag = reader.uint32();
      if ((tag >>> 3) !== 5) reader.skipType(tag & 7);
      else {
        if ((tag & 7) !== 2) return null;
        const block = reader.bytes();
        const panel = block.length && codec.decode('Exhibit', block);
        if (panel?.kind !== 3) continue;
        if (display) return null;
        display = panel;
      }
    }
    return display || null;
  } catch {
    return null;
  }
}

// The shine marker can also appear on eggs. Only a matching adult product
// with its own colour, species and cub can contribute a stored animal.
function fromInventory(item) {
  const product = item?.item_detail?.ranch_product;
  const breed = byCub(product?.shine_item);
  if (!breed || breed.animalId !== String(product.src_animal_id) || product.glow?.active !== 2
    || adultIds.get(breed.animalId) !== String(item.id) || !uid(item.count)) return null;
  const animal = { breed: breed.animalId, cub: breed.itemId, glow: product.glow };
  return { slot: 0, uid: item.uid, item: item.id,
    box: { items: [{ id: item.id, detail: { animals: [animal] } }] } };
}

// A truncated box can identify the occupant without identifying its colour.
// The caller requires a slot or an independent production record.
function placedOrnament(row, now, placedAt = placedTime(row)) {
  const items = row.box?.items || [], product = items[0];
  const animals = product?.detail?.animals || [], animal = animals[0];
  let item = String(row.item ?? 0) === '0' ? product?.id : row.item;
  if (String(item ?? 0) === '0') {
    // A nested adult product must agree with both the species and the cub.
    const source = byCub(animal?.cub);
    if (!placedAt || placedAt > now + 60000 || !source || source.animalId !== String(animal.breed)
      || adultIds.get(source.animalId) !== String(animal.product)) return null;
    item = animal.product;
  }
  const entry = ornament({ ...row, item }, now);
  if (entry.known) return entry;
  const breed = breeds.find(b => adultIds.get(b.animalId) === entry.itemId);
  const matches = (value, expected) => String(value ?? 0) === '0' || String(value) === expected;
  if (!breed || !placedAt || placedAt > now + 60000 || items.length > 1 || animals.length > 1
    || !matches(product?.id, entry.itemId) || !matches(animal?.breed, breed.animalId)
    || !matches(animal?.cub, breed.itemId)) return null;
  // Do not borrow colour, effect or score from a similar animal in the bag.
  const brief = ornament({ ...row, item, box: null }, now);
  const production = displayProduction(row, now, placedAt);
  return { ...brief, placedAt, name: `闪耀${breed.name}`, animalId: breed.animalId, image: cubImage(breed),
    ...(production && { production }) };
}

// This fallback only labels a numbered display. Claims still use exhibit().
// A pair comes from the panel and the scene, never two rows of one response.
function partialDisplay(rows, now, allSlots) {
  const [left, right] = rows.map(row => {
    const product = row.box?.items?.[0];
    if (uid(row.item)) return String(row.item);
    if (uid(product?.id)) return String(product.id);
    const nested = String(product?.detail?.animals?.[0]?.product);
    return giantAdults.has(nested) ? nested : '0';
  });
  const sameAdult = allSlots && left === right && (giantAdults.get(left)
    || catalog.find(a => String(a.product_item?.id) === left));
  // If one copy is undated, keep only the dated giant's own details and clock.
  if (sameAdult && giantAdults.has(left) && rows.some(placedTime))
    rows = rows.filter(row => String(row.placed_at_ms ?? 0) !== '0');
  const start = placedTime(rows[0]);
  if (rows.some(row => placedTime(row) !== start || (!start && String(row.placed_at_ms ?? 0) !== '0'))
    || start > now + 60000) return;
  const timers = rows.filter(row => row.production?.length)
    .map(row => displayProduction(row, now, start, true));
  const [first] = timers;
  const production = first && timers.every(t => t?.count === first.count && t.nextAt === first.nextAt) ? first : null;
  if (!production && !sameAdult && !(start && (giantAdults.has(left) || giantAdults.has(right)))) return;

  // A placement can lose its item UID. Only the adult, breed and cub of this
  // placement may identify it. An egg, a different batch or conflicting IDs
  // must not fill in the gap.
  const products = rows.flatMap(row => row.box?.items || []);
  const animals = products.flatMap(product => product.detail?.animals || []);
  const ids = values => new Set(values.map(id => String(id ?? 0)).filter(id => id !== '0'));
  const instances = ids([...rows.map(r => r.uid), ...products.map(p => p.uid)]);
  if (instances.size > 1) return;
  // A readback may contain only the freshly queried panel. Keep its own
  // details for display, but never combine different source records.
  const sameSource = start && (rows.length === 1 || left === right) && rows.every(giantSource);
  const adults = ids([...rows.map(r => r.item), ...products.map(p => p.id),
    ...animals.map(a => sameSource ? null : a.product)]);
  const species = ids(animals.map(a => a.breed));
  const cubs = ids(animals.map(a => a.cub));
  // The timer is a slot field. If both snapshots agree on the placement
  // and the timer, a conflicting animal detail cannot invalidate that clock.
  function conflictingDetail() {
    if (!sameAdult) return;
    const entry = ornament({ slot: rows[0].slot, item: '0' }, now);
    return { ...entry, reportedAdult: sameAdult.name, image: require('../config/gameConfig').getItemImageById(left), placedAt: start,
      ...(start && timers.length === 2 && production && { production }) };
  }
  if (adults.size > 1 || species.size > 1) return conflictingDetail();
  const [adult] = adults;
  const [speciesId] = species;
  const [cub] = cubs;
  const giant = giantAdults.get(adult);
  if (giant) {
    if ((speciesId && speciesId !== String(giant.id)) || [...cubs].some(id => !matchesGiantCub(giant, id))
      || (cubs.size > 1 && (!start || left !== adult || right !== adult))
      || rows.some(r => r.box?.items?.length > 1 || r.box?.items?.[0]?.detail?.animals?.length > 1))
      return conflictingDetail();
    const shade = row => row.box?.items?.[0]?.detail?.animals?.[0]?.glow?.color;
    const best = rows.find(r => scoredColor(shade(r))) || rows.find(r => shade(r));
    const color = best && shade(best);
    const samePlacement = start && left === adult && right === adult;
    const consistent = color && rows.map(shade).filter(Boolean).every(c =>
      c.id === color.id && ((c.tier === color.tier && c.score === color.score)
        || (samePlacement && scoredColor(color) && colorSummary(c))));
    const row = consistent && best;
    const entry = ornament({ slot: rows[0].slot, box: row?.box, item: adult, uid: '0' }, now);
    return { ...entry, known: false, name: `闪耀${giant.name}`, animalId: String(giant.id),
      image: require('../config/gameConfig').getItemImageById(adult), placedAt: start, ...(production && { production }) };
  }
  if (cubs.size > 1) return conflictingDetail();
  // Accept a base cub ID only when both adult records and the species
  // independently identify that cub. It is never a breeding or claim ID.
  const baseCub = sameAdult && speciesId === String(sameAdult.id) && cub === String(sameAdult.cub_item_id);
  const breed = breeds.find(b => (!adult || adultIds.get(b.animalId) === adult)
    && (!speciesId || speciesId === b.animalId) && (!cub || cub === b.itemId || baseCub)
    && (adult || speciesId || cub));
  // The breeding shop is a subset of the adult catalogue. An explicit
  // matching product and animal suffice for the label, never for buying.
  const match = !breed && !cub && (sameAdult && !speciesId ? sameAdult
    : speciesId && adultIds.get(speciesId) === adult && catalog.find(a => String(a.id) === speciesId));
  if (!breed && !match && (adult || speciesId || cub)) return conflictingDetail();
  const item = adult || (breed && adultIds.get(breed.animalId)) || '0';
  const row = rows.find(r => r.box?.items?.[0]?.detail?.animals?.[0]?.glow?.color) || rows[0];
  const entry = ornament({ ...row, item, uid: '0' }, now);
  const name = breed?.name || match?.name;
  return { ...entry, ...(production && { production }), placedAt: start, name: name ? `闪耀${name}` : '闪耀动物',
    animalId: breed?.animalId || (match && String(match.id)) || '', image: cubImage(breed) };
}

// Counts in the five active colour bonuses describe the current display,
// not the collection book. Two snapshots describe the same slots, never add them.
function displayEffects(panels) {
  let confirmed;
  for (const panel of panels) {
    const rows = panel?.effects;
    if (!rows?.length) continue;
    const values = new Map();
    for (const row of rows) {
      if (!effects[row?.color] || values.has(row.color) || !integer(row.count)
        || !integer(row.value) || !!row.count !== !!row.value) return { conflict: true };
      values.set(row.color, { count: row.count, value: row.value });
    }
    const active = [...values].filter(([, row]) => row.count).sort(([a], [b]) => a - b);
    const count = active.reduce((sum, [, row]) => sum + row.count, 0);
    if (count > DISPLAY_CAPACITY || (confirmed && (confirmed.count !== count || active.some(([id, row]) =>
      confirmed.values.get(id)?.count !== row.count || confirmed.values.get(id)?.value !== row.value))))
      return { conflict: true };
    confirmed = { values, count, active };
  }
  return confirmed;
}

function fitsEffects(entries, bonuses) {
  if (!bonuses) return true;
  if (bonuses.conflict || entries.length > bonuses.count) return false;
  const counts = new Map();
  for (const row of entries) {
    if (!row.known) continue;
    const n = (counts.get(row.color) || 0) + 1;
    if (n > (bonuses.values.get(row.color)?.count || 0)) return false;
    counts.set(row.color, n);
  }
  return true;
}

// A time and an adult identity need a second placement signal. Never assign
// a number from row order, or reinterpret an item with a bag UID as placed.
function unnumberedOrnament(row, now, bonuses) {
  const product = row.box?.items?.[0];
  if (uid(row.uid) || uid(product?.uid)) return;
  const placedAt = placementTime(row);
  if (!placedAt || placedAt > now + 60000) return;
  const entry = placedOrnament(row, now, placedAt);
  if (!entry || (entry.known && (!entry.tier || !entry.score))) return;
  const production = displayProduction(row, now, placedAt);
  if (!production && (!entry.known || !bonuses?.values?.get(entry.color)?.count)) return;
  return { ...entry, placedAt, unnumbered: true, ...(production && { production }) };
}

const placementKey = row => [row.itemId, row.placedAt, row.color, row.tier, row.score].join(':');

// Use the full, current panel for all writes. A scene, inventory or partial
// list can prove ownership but cannot prove a slot is free or a species missing.
function readableDisplay(raw, now) {
  const live = exhibit(raw.exhibit, now);
  const panels = raw.exhibit?.exhibits || [];
  const current = panels.filter(panel => panel?.kind === 3);
  const scene = raw.sceneExhibit?.kind === 3 ? raw.sceneExhibit : null;
  const bonuses = current.length > 1 ? { conflict: true } : displayEffects([...current, scene]);
  const unnumbered = [new Map(), new Map()];
  const sources = new Map();
  const entries = [];
  const byInstance = new Map(), placed = new Map(), stored = new Map();
  let complete = !!live;
  function include(row, primary, shinePanel = primary) {
    if (shinePanel && row?.slot === 0) {
      const extra = unnumberedOrnament(row, now, bonuses);
      if (extra) {
        complete = false;
        const key = placementKey(extra);
        const source = unnumbered[primary ? 0 : 1];
        if (!source.get(key)?.production) source.set(key, extra);
        return;
      }
    }
    if (!row || !decorId(row.slot)) {
      if (shinePanel) complete = false;
      return;
    }
    if (shinePanel && row.slot) {
      if (!sources.has(row.slot)) sources.set(row.slot, []);
      sources.get(row.slot).push(row);
    }
    const nested = row.box?.items?.[0];
    const id = uid(row.uid) ? String(row.uid) : uid(nested?.uid) ? String(nested.uid) : '';
    let entry = ornament({ ...row, uid: id }, now);
    if (!entry.known) {
      if (shinePanel) complete = false;
      if (!shinePanel || !row.slot) return;
      entry = placedOrnament({ ...row, uid: id }, now);
      if (!entry) return;
    }
    if (shinePanel && !row.slot && (!id || placementTime(row) || row.production?.length)) {
      entry.locationUnknown = true;
      complete = false;
    }
    // A stack without either UID can establish the animal's presence, never
    // its quantity. Prefer the identified copy when the same bag supplies it.
    const traits = [entry.itemId, entry.score, entry.tier, entry.color].join(':');
    const alike = !row.slot && stored.get(traits);
    // A bag UID can suppress a second copy in stock, never another slot.
    const instance = id && byInstance.get(id);
    if (row.slot && instance && instance.slot !== row.slot) complete = false;
    const prior = row.slot ? placed.get(row.slot) : instance || (alike && (!id || !alike.uid) && alike);
    if (prior) {
      if (row.slot && prior.slot === entry.slot && prior.itemId === entry.itemId
        && (!prior.uid || !id || prior.uid === id)) {
        // Preserve the richer fields from the other response for this one
        // identifiable occupant. A partial list remains ineligible for writes.
        if (!prior.known && entry.known) {
          const production = entry.production || (entry.placedAt === prior.placedAt && prior.production);
          if (!production) delete prior.production;
          Object.assign(prior, entry, { uid: entry.uid || prior.uid, placedAt: entry.placedAt || prior.placedAt });
          if (production) prior.production = production;
          if (prior.uid) byInstance.set(prior.uid, prior);
          return;
        }
        if (!entry.known && prior.known) return;
      }
      if (!id && !row.slot) complete = false;
      if (!shinePanel && !row.slot && prior.locationUnknown && prior.itemId === entry.itemId
        && prior.color === entry.color && prior.score === entry.score && prior.tier === entry.tier)
        delete prior.locationUnknown;
      if (id && !prior.uid && !row.slot) {
        prior.uid = id;
        byInstance.set(id, prior);
      }
      if (prior.itemId !== entry.itemId || prior.score !== entry.score || prior.tier !== entry.tier
        || prior.color !== entry.color || prior.slot !== entry.slot || (id && prior.uid && id !== prior.uid))
        complete = false;
      return;
    }
    if (!entry.slot) stored.set(traits, entry);
    if (!primary) complete = false;
    if (id) byInstance.set(id, entry);
    if (entry.slot) placed.set(entry.slot, entry);
    entries.push(entry);
  }
  // Incomplete snapshots may list a placed instance as bag stock. Record
  // occupied slots before stock, so one instance never hides its own slot.
  for (const placedFirst of [true, false]) {
    for (const panel of panels) {
      for (const row of panel?.pieces || [])
        if (!!row?.slot === placedFirst) include(row, panel.kind === 3);
    }
    for (const row of scene?.pieces || [])
      if (!!row?.slot === placedFirst) include(row, false, true);
  }
  for (const item of raw.bag?.physical_items || []) include(fromInventory(item), false);
  for (const [slot, rows] of sources) {
    const prior = placed.get(slot);
    if (prior?.production || bonuses?.conflict || (!prior && placed.size >= DISPLAY_CAPACITY)) continue;
    if (rows.length > 1 && (rows.length !== 2 || !scene?.pieces?.includes(rows[1])
      || !current[0]?.pieces?.includes(rows[0]))) continue;
    const partial = partialDisplay(rows, now, bonuses?.count === sources.size);
    if (!partial) continue;
    if (prior) {
      if (!partial.production || partial.itemId !== prior.itemId || partial.placedAt !== prior.placedAt) continue;
      prior.production = partial.production;
    } else {
      placed.set(slot, partial);
      entries.push(partial);
    }
    complete = false;
  }
  const numbered = [...placed.values()];
  const conflict = !fitsEffects(numbered, bonuses);
  if (complete && !conflict && (!bonuses || bonuses.count === numbered.length)) {
    const { entries, available, used, limit, effects } = live;
    return { entries, available, used, limit, effects };
  }
  // A partial list cannot override a confirmed count. When the two sources
  // disagree on identities, keep only their common records and the bonuses.
  const [panelRows, sceneRows] = unnumbered;
  // An unnumbered timer can complete one matching detailed record, never two.
  const detailed = unnumbered.flatMap(rows => [...rows.values()]).filter(row => row.known);
  for (const rows of unnumbered) {
    for (const [key, brief] of rows) {
      if (brief.known) continue;
      const matches = detailed.filter(row => row.itemId === brief.itemId && row.placedAt === brief.placedAt);
      if (!matches.length) continue;
      rows.delete(key);
      const entry = matches[0];
      if (matches.every(row => placementKey(row) === placementKey(entry)))
        rows.set(placementKey(entry), { ...entry, production: entry.production || brief.production });
    }
  }
  const others = [];
  for (const key of new Set([...panelRows.keys(), ...sceneRows.keys()])) {
    if (panelRows.size && sceneRows.size && !(panelRows.has(key) && sceneRows.has(key))) continue;
    const extra = panelRows.get(key)?.production ? panelRows.get(key) : sceneRows.get(key) || panelRows.get(key);
    if (numbered.some(row => row.itemId === extra.itemId && row.placedAt === extra.placedAt)) continue;
    others.push(extra);
  }
  const all = [...numbered, ...others];
  const matched = all.length <= DISPLAY_CAPACITY && fitsEffects(all, bonuses);
  if (matched) entries.push(...others);
  const identified = matched ? all.length : numbered.length;
  const count = conflict ? numbered.length : bonuses?.count ?? identified;
  const unnamed = count - identified;
  const active = conflict ? [] : (bonuses?.active || []).map(([id, row]) =>
    ({ name: effects[id], colorName: colors[id], count: row.count, value: row.value }));
  const slots = rows => rows.length ? [...new Set(rows.flatMap(group =>
    (group.pieces || []).map(piece => piece?.slot).filter(id => id && decorId(id))))].sort((a, b) => a - b) : null;
  const slotSources = { panel: slots(current), scene: slots(scene ? [scene] : []) };
  if (!entries.length && !conflict && !count && !slotSources.panel?.length && !slotSources.scene?.length) return null;
  const order = row => row.slot || (row.unnumbered ? 0x80000000 : 0x80000001);
  entries.sort((a, b) => order(a) - order(b));
  return { entries, available: [], used: count, limit: DISPLAY_CAPACITY, effects: active, readOnly: true, slotSources,
    ...(unnamed && { unnamed }), ...(conflict && { effectConflict: true }) };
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
  const display = readableDisplay(raw, now);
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
  return { unlocked: true, remaining, display, animals, ...(raw.shineCoopCheck && { coopCheck: raw.shineCoopCheck }),
    // 背包显示实存总数。这里不判定礼包能否使用或出售。
    gifts: balance(raw.bag, '300001').total };
}

// 来源只由放养回执和实扣库存共同确认。服务端的变异类型保持原值。
// The current coop identifies the cub even while the mutation type is zero.
// Missing field: keep the legacy evidence path. A contradictory identity
// must not be replaced by a previous occupant or counted as a missing breed.
function sceneCub(detail) {
  const id = String(detail?.shine_cub_item_id ?? 0);
  if (id === '0') return;
  const breed = byCub(id);
  return breed && breed.animalId === String(detail.animal_id)
    && [0, 2].includes(detail.mutation?.mutation_type ?? 0) ? breed : null;
}
// A reduced entry scene can identify the occupants but omit their cub item.
// When necessary, use the one remaining AllCells read in this same scene.
// Never join by species alone, or copy an identity between occupants.
const activeCoops = cells => cells?.facilities?.filter(f => f.module_type === 6 && f.state === 1) || [];
function needsCoopCheck(cells) {
  const coops = activeCoops(cells);
  return !coops.length || coops.some(({ ranch }) => !ranch || !Array.isArray(ranch.animals)
    || ranch.animals.length !== ranch.animal_count || ranch.animals.some(a =>
      breeds.some(b => b.animalId === String(a.animal_id)) && !a.mutation?.mutation_type && !sceneCub(a)));
}

function checkCoops(cells, detail) {
  const first = activeCoops(cells);
  const latest = activeCoops(detail);
  const check = { complete: true, recovered: 0 };
  const same = (a, b) => String(a) === String(b);
  // Some compact animal rows omit the redundant enclosing ranch ID.
  const belongs = (a, id) => same(a.ranch_inst_id ?? 0, 0) || same(a.ranch_inst_id, id);
  const valid = (ranch, id) => ranch && same(ranch.ranch_inst_id, id) && ranch.husbandry_type === 1
    && Number.isInteger(ranch.capacity) && ranch.capacity > 0 && Array.isArray(ranch.animals)
    && ranch.animals.length === ranch.animal_count && ranch.animal_count <= ranch.capacity
    && new Set(ranch.animals.map(a => a.slot_index)).size === ranch.animal_count
    && new Set(ranch.animals.map(a => a.animal_inst_id)).size === ranch.animal_count
    && ranch.animals.every(a => belongs(a, id) && a.slot_index > 0 && a.slot_index <= ranch.capacity
      && a.animal_inst_id > 0 && uid(a.animal_id) && sceneCub(a) !== null);
  if (!latest.length || cells.grid_width !== detail.grid_width || cells.grid_height !== detail.grid_height
    || new Set(latest.map(f => String(f.instance_id))).size !== latest.length
    || first.some(f => !latest.some(other => same(other.instance_id, f.instance_id))))
    return { complete: false, recovered: 0 };
  for (const next of latest) {
    const id = next.instance_id;
    const prior = cells.facilities.filter(f => same(f.instance_id, id));
    const [current] = prior;
    const old = current?.ranch;
    const fresh = next.ranch;
    if (!uid(id) || !valid(fresh, id) || prior.length > 1 || (current && (!first.includes(current)
      || current.facility_id !== next.facility_id || current.level !== next.level))
      || (old && (!same(old.ranch_inst_id, id) || old.animal_count !== fresh.animal_count || old.capacity !== fresh.capacity))) {
      check.complete = false;
      continue;
    }
    const seen = new Set();
    let changed = false;
    let recovered = 0;
    const animals = fresh.animals.map(a => ({ ...a }));
    for (const a of old?.animals || []) {
      const b = animals.find(item => item.slot_index === a.slot_index);
      if (!b || seen.has(a.slot_index) || !belongs(a, id) || b.animal_inst_id !== a.animal_inst_id
        || !same(b.animal_id, a.animal_id) || (uid(a.grow_ready_at_ms) && uid(b.grow_ready_at_ms)
          && !same(a.grow_ready_at_ms, b.grow_ready_at_ms))) {
        changed = true;
        break;
      }
      seen.add(a.slot_index);
      const previous = sceneCub(a);
      const before = a.mutation?.mutation_type || 0;
      const after = b.mutation?.mutation_type || 0;
      if (previous === null || (before && before !== after) || (previous && after === 1)
        || (after === 1 && !before)) {
        changed = true;
        break;
      }
      if (previous && !sceneCub(b)) b.shine_cub_item_id = previous.itemId;
      if (!previous && before !== 2 && (sceneCub(b) || after === 2)) recovered++;
    }
    if (changed) {
      check.complete = false;
      continue;
    }
    for (const a of animals) {
      if (!seen.has(a.slot_index) && (sceneCub(a) || a.mutation?.mutation_type === 2)) recovered++;
    }
    // Commit an entire matching coop, including its shelf occupancy and timers.
    const ranch = { ...fresh, animals };
    if (current) current.ranch = ranch;
    else cells.facilities.push({ ...next, ranch });
    check.recovered += recovered;
  }
  return check;
}


function markCub(animal, sources, detail) {
  const current = sceneCub(detail);
  if (current === null) animal.shineConflict = true;
  if (animal.shineConflict || ![0, 2].includes(animal.mutation?.mutation_type ?? 0)) return;
  const source = Array.isArray(sources) && sources.find(row => row.id === animal.id && row.ranchId === animal.ranchId
    && row.animalId === animal.animalId && row.slot === animal.slot
    && (!animal.growReadyAtMs || !row.growReadyAtMs || row.growReadyAtMs === animal.growReadyAtMs));
  const breed = current || byCub(source?.itemId);
  if (breed && breed.animalId === animal.animalId) {
    animal.shineCubId = breed.itemId;
    if (current) animal.shineFromScene = true;
    animal.name = '闪耀' + breed.name;
    if (source && source.itemId === breed.itemId) return source;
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

// The game shares a harvest button but settles each ornament separately.
// The scene can advertise a slot. A write also requires a freshly read panel.
const giftPlacement = row => [row.slot, row.placedAt, row.itemId, row.color].join(':');

function giftIdentity(row) {
  if ((!row?.known && !row?.giftVerified) || !row.slot || !decorId(row.slot) || !row.placedAt) return null;
  return [giftPlacement(row), row.tier, row.score].join(':');
}

function currentGiftRows(raw, now) {
  const scene = raw.sceneExhibit?.kind === 3 ? exhibit({ exhibits: [raw.sceneExhibit] }, now) : null;
  const panel = raw.exhibit ? exhibit(raw.exhibit, now) : scene;
  if (!panel || (raw.sceneExhibit && !scene) || (raw.shineView && !raw.exhibit)) return [];
  if (!scene || scene === panel) return panel.gifts.filter(row => !row.source && row.giftVerified && row.production);

  const proven = [];
  for (const row of panel.gifts) {
    const other = scene.gifts.find(candidate => candidate.slot === row.slot);
    const drop = row.production, peer = other?.production;
    if (!drop || !peer || row.source !== other.source || peer.count !== drop.count || peer.nextAt !== drop.nextAt || peer.bound !== drop.bound
      || (row.instance && other.instance && row.instance !== other.instance)) continue;
    const instance = row.instance || other.instance;
    if (row.giftVerified && other.giftVerified) {
      if (giftIdentity(row) === giftIdentity(other)) proven.push({ ...row, instance });
    } else if (row.giftVerified !== other.giftVerified && giftPlacement(row) === giftPlacement(other)) {
      // Carry the complete identity forward when the fresh panel is abbreviated.
      const detail = row.giftVerified ? row : other;
      proven.push({ ...detail, instance, matchedSummary: true, summaryPanel: !row.giftVerified });
    }
  }
  return proven;
}

function giftHoldOutstanding(key, rows, now) {
  const fields = key.split(':');
  const [slot, placedAt] = fields.map(Number);
  const instance = fields[6];
  const row = rows.find(candidate => candidate.slot === slot);
  if (!row) return true;
  if (row.placedAt > placedAt) return false;
  // Older holds contain only the six placement and rating fields.
  return giftIdentity(row) !== fields.slice(0, 6).join(':') || (instance && instance !== row.instance)
    || row.production.count !== 0 || row.production.nextAt <= now;
}

function giftSlots(raw, level, now) {
  if (!active(level) || building(raw)?.state !== 1) return [];
  const slots = [];
  for (const row of currentGiftRows(raw, now)) {
    const drop = row.production;
    if (!drop.count || (drop.nextAt && drop.nextAt <= now + 2500)) continue;
    slots.push({ slot: row.slot, count: drop.count, nextAt: drop.nextAt, identity: giftIdentity(row),
      ...(row.summaryPanel && { summaryPanel: true }), ...(row.source && { source: row.source }),
      ...((row.matchedSummary || row.source) && row.instance && { instance: row.instance }) });
  }
  // Free full slots first. A running timer takes precedence over a later one.
  return slots.sort((a, b) => (a.nextAt || 0) - (b.nextAt || 0) || a.slot - b.slot);
}

function verifyGift(plan, reply, after, now, sameItems, unknown) {
  const target = plan.shineTerms.gift;
  const [settled] = reply.collected || [];
  const emptied = rows => {
    const row = rows?.find(entry => entry.slot === target.slot);
    const matched = giftIdentity(row) === target.identity
      || (target.summaryPanel && row?.giftSummary && target.identity.startsWith(giftPlacement(row) + ':'));
    if (matched && row.source === target.source && row.production?.count === 0 && row.production.nextAt > now
      && (!target.instance || !row.instance || target.instance === row.instance)) return row;
  };
  // The current scene already corroborated the panel before dispatch. Both
  // the receipt and the fresh panel must independently confirm the same target.
  const fresh = after.exhibit && ((target.summaryPanel || target.source) && !after.sceneExhibit
    ? exhibit(after.exhibit, now)?.gifts : currentGiftRows(after, now));
  const change = reply.changes?.length === 1 && emptied(exhibit({ exhibits: reply.changes }, now)?.gifts);
  const readback = emptied(fresh);
  if (reply.collected?.length !== 1 || settled.slot !== target.slot || settled.count !== target.count
    || reply.rewards?.length !== 1 || !sameItems(reply.rewards, plan.expectedRewards)
    || !change || !readback || (target.instance && change.instance !== target.instance && readback.instance !== target.instance))
    unknown('闪耀礼包的位号、产出或奖励与本次领取不符，已保留原单');
  return reply.rewards;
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
  if (plan.action === 'claimShineGift') {
    const gift = state.giftSlots?.find(row => row.slot === input?.slot);
    if (!gift || Object.keys(input).length !== 1) fail('RANCH_STATE_CHANGED', '展示位或可领数量已变化，请刷新牧场');
    plan.label = `${gift.slot} 号位 · 领取闪耀礼包`;
    plan.payload = { slots: [gift.slot] };
    plan.expectedRewards = [itemDto({ id: '300001', count: gift.count })];
    plan.shineTerms = { gift };
    plan.resultKeys = [gift.instance ? `${gift.identity}:${gift.instance}` : gift.identity];
    return;
  }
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
    const target = !panel?.readOnly && panel?.available.find(row => row.uid === input.uid);
    if (!target || panel.used >= panel.limit) fail('RANCH_STATE_CHANGED', '此装扮不可用或展示位已满');
    plan.label = '放置' + target.name + ' · ' + target.effect;
    plan.payload = { uid: target.uid, kind: 1 };
    const previous = panel.entries.filter(x => x.slot).sort((a, b) => a.slot - b.slot);
    plan.shineTerms = { target, used: panel.used, previous };
  }
}

function verify(plan, reply, after, now, sameItems, unknown) {
  if (!after) unknown('请先核对培育所最新进度');
  if (plan.action === 'claimShineGift') return verifyGift(plan, reply, after, now, sameItems, unknown);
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
  if (state.shine?.coopCheck?.complete === false || !display || display.readOnly || display.entries.some(row => !row.known)
    || state.animals.some(row => row.shineConflict)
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
  if (action === 'claimShineGift') {
    const gift = state.giftSlots?.[0];
    return gift ? selected({ slot: gift.slot }) : {};
  }
  if (action === 'displayShine') {
    const display = data.display;
    if (display?.readOnly) return { reason: 'shine_collection_unavailable' };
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
  if (plan.action === 'claimShineGift') {
    const target = plan.shineTerms?.gift;
    return !!target && policy.harvest && state.giftSlots?.some(row => row.identity === target.identity
      && row.count === target.count && row.nextAt === target.nextAt && row.slot === target.slot)
      && plan.payload.slots.length === 1 && plan.payload.slots[0] === target.slot && plan.count === 1
      && !plan.costItems.length && plan.expectedRewards.length === 1 && plan.expectedRewards[0].id === '300001'
      && plan.expectedRewards[0].count === String(target.count);
  }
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

module.exports = { SCHEMA, ROUTES, album, active, byCub, breeds, sceneDisplay, summarize, building, giftSlots, giftIdentity, currentGiftRows, giftHoldOutstanding, collection, prepare, verify, inspect, allows, refusal, observePlacements, markCub, sceneCub, needsCoopCheck, checkCoops, openSlots };
