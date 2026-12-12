'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setup, friend, company } = require('./fixtures/travel-party');
const { type, rpc } = require('../src/services/shop-travel-rpc');

const one = 1700001;
const two = 1700002;
const special = 1700004;
const item = (id, count = 1) => ({ id, count });
const message = (kind, id = one) => ({ kind, id, gid: friend, name: '小青', created: 101, message: 'mail-example-123' });
const secrets = new RegExp([friend, company, message(1).message].join('|'));
const read = (f, card = one) => f.api.cards({ card });
const unlock = (ui, id) => {
  const card = ui.inventory.find(c => c.id === id);
  return { action: 'unlockCard', card: id, cost: card.cost, ref: card.unlock };
};
const exchange = (ui, action) => ({ action, card: ui.selected, ref: ui.peers.find(row => action === 'giftCard' ? row.give : row.ask)?.ref });

test('the first card without claim history is a populated book and the first milestone remains claimable', async t => {
  const f = setup(t);
  f.GetCardBook = { cards: [item(one)], albums: [] };
  const data = (await f.api.panel()).travel.progress;
  assert.equal(data.cards, 1);
  assert.equal(data.album.status, 'available');
  assert.equal(data.album.tiers.length, 5);
  assert.equal(data.atlas.length, 11);
  assert.equal(data.skills.length, 15);
  assert.equal(data.keepsakes.length, 6);
  f.GetCardBook.cards.push(...[two, 1700003, special, 1700005].map(id => item(id)));
  f.now += 61;
  assert.equal((await f.api.panel()).travel.progress.bookReady, 1);
  f.GetCardBook.albums.push({ book: 3, claimed: [] });
  f.now += 61;
  assert.equal((await f.api.panel()).travel.progress.bookReady, 0);
});

test('the book has all 40 cards, locations, real quota, no personal identifiers and no contacts until needed', async t => {
  const f = setup(t);
  const book = await f.api.cards();
  assert.equal(book.inventory.length, 40);
  assert.deepEqual([...new Set(book.inventory.map(c => c.cost))].sort(), [10, 20, 60]);
  assert.equal(book.inventory.filter(c => c.exchange).length, 35);
  assert.equal(book.inventory.filter(c => c.cities.length).length, 40);
  assert.equal(book.funds, 35);
  assert.deepEqual(book.remaining, { gifts: 3, requests: 1 });
  assert.ok(!f.calls.includes('ListSentInvites'));
  assert.ok(!f.calls.includes('GetFriendCardCounts'));
  f.GetCardInbox.messages = [message(1)];
  const ui = await read(f);
  assert.ok(ui.mail[0].claim);
  assert.equal(ui.peers.filter(p => p.ask).length, 1);
  assert.doesNotMatch(JSON.stringify(ui), secrets);
  assert.equal(f.calls.filter(m => m === 'GetFriendCardCounts').length, 1);
  assert.ok(!f.writes.length);
});

test('friend counts require permission and valid explicit quantities, and a transfer preserves the only copy', async t => {
  for (const count of [0, 1, 2, 3]) {
    const f = setup(t);
    f.GetCardBook.cards.push(item(one, count));
    f.GetFriendCardCounts.count = count;
    const first = await read(f);
    assert.equal(first.peers.some(p => p.give), count > 1);
    assert.equal(first.peers.some(p => p.ask), !count);
    f.GetFriendCardCounts.friends = [{ gid: friend, valid: true }, { gid: company, count: 3, valid: false }];
    const incomplete = await read(f);
    assert.ok(incomplete.peers.every(row => !row.give && !row.ask && row.count === null));
    f.GetFriendCardCounts.friends = [{ gid: friend, valid: true, unlocked: true, count: 3 }];
    f.GetFriendCardCounts.count++;
    assert.deepEqual((await read(f)).peers, []);
  }
});

test('manual gift and request bind the selected friend, reread stock and quota and save receipts before the write', async t => {
  for (const action of ['giftCard', 'askCard']) {
    const f = setup(t);
    const gift = action === 'giftCard';
    if (gift) {
      f.GetCardBook.cards.push(item(one, 2));
      f.GetFriendCardCounts.count = 2;
    }
    const ui = await read(f);
    const args = exchange(ui, action);
    f.onWrite = () => gift ? { card: item(one), gifts: 2 } : { requests: 0 };
    const out = await f.action(args);
    assert.equal(out.attempted, true);
    assert.ok(!out.pending && !out.failed);
    const { input, method, record } = f.writes[0];
    assert.equal(method, gift ? 'GiftCard' : 'RequestCard');
    assert.match(input.request, /^[a-f0-9-]{36}$/);
    assert.equal(input.gid, gift ? company : friend);
    assert.equal(input.id, one);
    assert.ok(record.cards.holds[gift ? 'gifts' : 'requests']);
    assert.doesNotMatch(JSON.stringify([record, f.record(), out]), secrets);
    await assert.rejects(f.action(args), /变化/);
    assert.equal(f.writes.length, 1);
  }
});

test('deleted and blocked friends, stale quota, account changes and custom targets cannot trigger a transfer', async t => {
  const changes = [
    f => { f.GetDailyQuota.requests = 0; }, f => { f.GetCardBook.cards.push(item(one)); },
    f => { f.socket = {}; }, f => { f.owner = 'two'; }, f => { f.quiet = true; },
    f => { f.GetFriendCardCounts.friends[0].count = 1; },
    f => { f.ListSentInvites.friends.shift(); },
    f => { f.onRead = m => { if (m === 'GetFriendCardCounts') f.blocked.add(friend); }; },
    f => { f.onRead = m => { if (m === 'GetFriendCardCounts') f.quiet = true; }; },
    f => { f.onRead = m => { if (m === 'GetFriendCardCounts') f.now += 86400; }; },
  ];
  for (const change of changes) {
    const f = setup(t);
    const args = exchange(await read(f), 'askCard');
    change(f);
    const rejected = await f.action(args).then(out => out.failed, () => true);
    assert.ok(rejected);
    assert.equal(f.writes.length, 0);
  }
  const f = setup(t);
  await assert.rejects(f.action({ action: 'giftCard', ref: 'invented', gid: friend, card: one }), /变化/);
});

test('mail actions match type, message and exact inventory before crediting; decline confirms removal', async t => {
  for (const action of ['claimCard', 'agreeCard', 'declineCard']) {
    const f = setup(t);
    const claim = action === 'claimCard';
    if (!claim) f.GetCardBook.cards.push(item(one, 2));
    f.GetCardInbox.messages.push(message(claim ? 1 : 2));
    const row = (await f.api.cards()).mail[0];
    assert.equal(row.claim, claim);
    assert.equal(row.agree, !claim);
    await assert.rejects(f.action({ action: claim ? 'agreeCard' : 'claimCard', ref: row.ref }), /变化/);
    f.onWrite = () => {
      f.GetCardInbox.messages = [];
      return claim ? { card: item(one) } : action === 'agreeCard' ? { card: item(one), gifts: 2 } : {};
    };
    const out = await f.action({ action, ref: row.ref });
    assert.ok(!out.pending && !out.failed && out.attempted);
    assert.deepEqual(f.writes[0].input, { message: message(1).message });
    assert.equal(f.writes[0].method, claim ? 'ClaimCardGift' : action === 'agreeCard' ? 'AgreeCardRequest' : 'RejectCardRequest');
    f.GetCardInbox.messages.push(message(claim ? 1 : 2));
    const repeated = (await f.api.cards()).mail[0];
    assert.ok(!repeated.claim && !repeated.agree && !repeated.decline);
    assert.doesNotMatch(JSON.stringify([out, f.record()]), secrets);
  }
});

test('auto mail sorts by need, protects single copies and prioritizes free gifts over fragment use', async t => {
  for (const [flags, kind, count, method] of [
    [{ autoReceive: true, dailyFragments: 30 }, 1, 0, 'ClaimCardGift'],
    [{ autoGive: true }, 2, 2, 'AgreeCardRequest'],
    [{ autoGive: true, autoDecline: true }, 2, 1, 'RejectCardRequest'],
  ]) {
    const f = setup(t);
    await f.configure(flags);
    f.GetCardBook.cards.push(item(one, count));
    f.GetCardInbox.messages.push(message(kind));
    f.onWrite = () => {
      f.GetCardInbox.messages = [];
      return { card: item(one), gifts: 2 };
    };
    await f.tick();
    assert.deepEqual(f.writes.map(w => w.method), [method]);
    assert.equal(f.record().cards.spent, 0);
    assert.ok(!f.calls.includes('GetFriendCardCounts'));
  }
});

test('automatic transfer probes at most one selected card per check and rotates through missing cards', async t => {
  const f = setup(t);
  const selected = [];
  await f.configure({ autoAsk: true });
  f.onRead = (method, input) => {
    if (method === 'GetFriendCardCounts') {
      selected.push(input.id);
      f.GetFriendCardCounts.friends[0].count = selected.length === 3 ? 4 : 0;
    }
  };
  f.onWrite = () => ({ requests: 0 });
  for (let i = 0; i < 3; i++) {
    await f.tick();
    assert.equal(selected.length, i + 1);
    if (i < 2) await f.tick();
    f.now += 300;
  }
  assert.equal(new Set(selected).size, 3);
  assert.deepEqual(f.writes.map(w => w.method), ['RequestCard']);
  const quiet = setup(t);
  await quiet.configure({ autoAsk: true, autoGive: true, autoReceive: true });
  quiet.calls.length = 0;
  quiet.quiet = true;
  await quiet.tick();
  assert.deepEqual(quiet.calls, ['GetTravelInfo']);
});

test('an empty quota response cannot open more credits; the last request is verified after an omitted zero', async t => {
  const f = setup(t);
  const args = exchange(await read(f), 'askCard');
  f.onWrite = () => { f.GetDailyQuota = {}; return {}; };
  const out = await f.action(args);
  assert.equal(out.attempted, true);
  assert.ok(!out.pending);
  assert.deepEqual((await f.api.cards()).remaining, { gifts: 0, requests: 0 });
});

test('fragment budget needs separate approval, live bag and exact receipt, free repeats never debit twice', async t => {
  const f = setup(t);
  await assert.rejects(f.configure({ dailyFragments: 20 }, false), /碎片/);
  await f.configure({ dailyFragments: 10 });
  f.onWrite = (_, { id }) => {
    f.GetCardBook.cards.push(item(id));
    f.fragments -= 10;
    return {};
  };
  const out = await f.tick();
  assert.ok(out.attempted && !out.pending);
  assert.equal(f.writes[0].method, 'UnlockCardByFragment');
  assert.equal(f.writes[0].record.cards.spent, 10);
  f.now += 310;
  await f.make().tick(() => true);
  assert.equal(f.writes.length, 1);
  f.now += 86400;
  await f.tick();
  assert.equal(f.writes.length, 2);
  assert.equal(f.record().cards.spent, 10);
});

test('a fragment quote is bound to the selected card, current bag and the exact cost', async t => {
  for (const change of [
    (f, o) => { o.cost--; }, (f, o) => { o.card = special; },
    f => { f.fragments--; }, f => { f.GetCardBook.cards.push(item(one)); },
    f => { f.fragments = -1; }, f => { f.GetCardBook.cards.push(item(two), item(two)); },
  ]) {
    const f = setup(t);
    const order = unlock(await f.api.cards(), one);
    change(f, order);
    await assert.rejects(f.action(order), /变化|冲突/);
    assert.equal(f.writes.length, 0);
  }
});

test('a lost or mismatched confirmation survives restart and does not stall free rewards or other mail', async t => {
  const f = setup(t);
  await f.configure({ dailyFragments: 20 });
  f.onWrite = () => ({ card: item(special, 2) });
  const out = await f.tick();
  assert.equal(out.pending, true);
  const id = f.writes[0].input.id;
  assert.equal(f.record().cards.spent, 10);
  f.now += 31;
  await f.make().tick(() => true);
  f.now += 91;
  await f.make().tick(() => true);
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.record().cards.holds, {});
  assert.match(f.record().recent.message, /未取得完整凭据/);
  assert.equal(unlock(await f.api.cards(), id).ref, '');
  f.GetCardInbox.messages.push(message(1));
  f.onWrite = () => ({ card: item(one) });
  const { ref } = (await f.api.cards()).mail[0];
  assert.ok((await f.action({ action: 'claimCard', ref })).attempted);
});

test('late balances do confirm, explicit rejection releases only its own automatic budget', async t => {
  const f = setup(t);
  await f.configure({ dailyFragments: 20 });
  f.onWrite = () => { throw Object.assign(new Error('no balance'), { isServerBusinessError: true, serverErrorCode: 1000019 }); };
  const denied = await f.tick();
  assert.equal(denied.failed, true);
  assert.equal(f.record().cards.spent, 0);
  f.now += 1805;
  f.onWrite = () => { throw new Error('lost'); };
  await f.tick();
  f.GetCardBook.cards.push(item(f.writes[1].input.id));
  f.fragments -= 10;
  f.now += 36;
  await f.make().tick(() => true);
  assert.equal(f.record().cards.spent, 10);
  assert.deepEqual(f.record().cards.holds, {});
  assert.match(f.record().recent.message, /已核对/);
});

test('marking new cards uses the exact visible set, supports automation and never repeats stale red dots', async t => {
  for (const auto of [false, true]) {
    const f = setup(t);
    await f.configure({ autoMark: auto });
    f.GetCardBook.cards.push({ ...item(one), fresh: true }, item(two), { ...item(special), fresh: true });
    const ui = await f.api.cards();
    f.onWrite = (_, { ids }) => ({ ids });
    const out = await (auto ? f.tick() : f.action({ action: 'markCards', ref: ui.mark }));
    assert.ok(out.attempted && !out.pending);
    assert.deepEqual(f.writes[0].input, { ids: [one, special] });
    assert.equal((await f.api.cards()).mark, '');
    f.now += 310;
    await f.tick();
    assert.equal(f.writes.length, 1);
  }
});

test('card wire adapter distinguishes inbox receipt, sender balance, request quota and array clearing', async () => {
  for (const [method, request, response, input, data] of [
    ['GetCardInbox', 'Empty', 'CardInbox', {}, { messages: [message(1)] }],
    ['GetDailyQuota', 'Empty', 'CardQuota', {}, { gifts: 3, requests: 1 }],
    ['GetFriendCardCounts', 'CardId', 'CardContacts', { id: one }, { friends: [] }],
    ['GiftCard', 'CardOrder', 'CardGiftReceipt', { request: 'unique', gid: friend, id: one }, { card: item(one), gifts: 2 }],
    ['RequestCard', 'CardOrder', 'CardRequestReceipt', { request: 'unique', gid: friend, id: one }, { requests: 0 }],
    ['ClaimCardGift', 'CardResponse', 'CardResult', { message: 'm' }, { card: item(one) }],
    ['AgreeCardRequest', 'CardResponse', 'CardGiftReceipt', { message: 'm' }, { card: item(one) }],
    ['RejectCardRequest', 'CardResponse', 'Empty', { message: 'm' }, {}],
    ['ClearNewCards', 'CardIds', 'CardIds', { ids: [one] }, { ids: [one] }],
    ['UnlockCardByFragment', 'CardId', 'CardResult', { id: one }, { card: item(one) }],
  ]) {
    const out = await rpc(method, input, async (service, name, bytes) => {
      assert.equal(service, 'gamepb.cardbookpb.CardBookService');
      assert.equal(name, method);
      const requestType = type(request);
      assert.deepEqual(bytes, requestType.encode(requestType.fromObject(input)).finish());
      return { body: type(response).encode(type(response).fromObject(data)).finish() };
    });
    assert.deepEqual(out, type(response).toObject(type(response).fromObject(data), { longs: String, arrays: true }));
  }
});


test('stock or quota lost while reading contacts never sends the final card', async t => {
  for (const stale of ['stock', 'quota']) {
    const f = setup(t);
    f.GetCardBook.cards = [item(one, 2)];
    f.GetFriendCardCounts.count = 2;
    const args = exchange(await read(f), 'giftCard');
    f.onRead = method => {
      if (method !== 'GetFriendCardCounts') return;
      if (stale === 'quota') f.GetDailyQuota.gifts = 0;
      else f.GetCardBook.cards[0].count = 1;
    };
    await f.action(args).catch(() => {});
    assert.equal(f.writes.length, 0);
  }
});

test('the fragment quote cannot use the balance from before the friend reads', async t => {
  const f = setup(t);
  await f.configure({ autoReceive: true, dailyFragments: 20 });
  f.onRead = method => { if (method === 'GetCardInbox') f.fragments = 0; };
  await f.tick();
  assert.equal(f.writes.length, 0);
  assert.equal(f.record().cards.spent, 0);
});

test('a gift from a blocked friend cannot starve an eligible request, and the roster is read just once', async t => {
  const f = setup(t);
  f.blocked.add(friend);
  f.GetCardInbox.messages = [message(1)];
  f.GetFriendCardCounts.friends[1].count = 2;
  await f.configure({ autoAsk: true, autoReceive: true });
  f.onWrite = () => ({ requests: 0 });
  await f.tick();
  assert.deepEqual(f.writes.map(w => [w.method, w.input.gid]), [['RequestCard', company]]);
  assert.equal(f.calls.filter(m => m === 'ListSentInvites').length, 1);
  assert.equal(f.calls.filter(m => m === 'GetFriendCardCounts').length, 1);
});

test('a stale resolved gift or a rejected mail in cooldown cannot monopolize future friend checks', async t => {
  for (const rejected of [false, true]) {
    const f = setup(t);
    f.GetCardInbox.messages = [message(1)];
    await f.configure({ autoAsk: true, autoReceive: true });
    f.onWrite = method => {
      if (method === 'RequestCard') return { requests: 0 };
      if (rejected) throw Object.assign(new Error('rejected'), { isServerBusinessError: true, serverErrorCode: 1000019 });
      return { card: item(one) };
    };
    await f.tick();
    assert.equal(f.writes[0].method, 'ClaimCardGift');
    assert.ok(!f.calls.includes('GetFriendCardCounts'));
    f.now += 310;
    await f.make().tick(() => true);
    assert.deepEqual(f.writes.map(w => w.method), ['ClaimCardGift', 'RequestCard']);
    assert.equal(f.calls.filter(m => m === 'GetFriendCardCounts').length, 1);
  }
});

test('automation waits for a reliable inbox before spending fragments if free gifts are enabled', async t => {
  for (const quiet of [true, false]) {
    const f = setup(t);
    f.quiet = quiet;
    f.GetCardInbox = {};
    await f.configure({ autoReceive: true, dailyFragments: 20 });
    await f.tick();
    assert.equal(f.writes.length, 0);
    assert.equal(f.record().cards.spent, 0);
    f.quiet = false;
    f.now += 301;
    f.GetCardInbox = { messages: [message(1)] };
    f.onWrite = () => ({ card: item(one) });
    await f.tick();
    assert.deepEqual(f.writes.map(w => w.method), ['ClaimCardGift']);
    assert.equal(f.record().cards.spent, 0);
  }
});

test('the 20-card display is separate from the advanced level 40 showcase and every local travel item has a name', async t => {
  const { cards, keepsakes } = require('../src/services/pet-travel-guide');
  const { getItemById, isSeedItem } = require('../src/config/gameConfig');
  const catalog = require('../src/gameConfig/TravelItems.json');
  assert.equal(catalog.length, 56);
  assert.equal(new Set(catalog.map(row => row.id)).size, catalog.length);
  assert.ok(catalog.every(row => !isSeedItem(row.id) && getItemById(row.id).auto_sell === false));
  assert.ok(catalog.every(row => !Object.hasOwn(getItemById(row.id), 'travel_card')));
  const f = setup(t);
  const album = (await f.api.panel()).travel.progress.album;
  assert.deepEqual(album.tiers.find(row => row.target === 20).rewards, [{ id: 610211, name: '甜心彩碟', count: '1' }]);
  assert.equal(getItemById(610312).name, '熊有成竹');
  for (const [id, name] of [...cards.map(card => [card.id, card.name]), ...keepsakes]) {
    assert.equal(getItemById(id).name, name);
    assert.equal(getItemById(id).auto_sell, false);
    assert.equal(isSeedItem(id), false);
  }
  for (const id of [206012, 203013, 207013, 208013, 205012, 201013, 202012, 209002])
    assert.match(getItemById(id).name, /^(熊猫汤泉|川蜀远山)/);
});

test('automatic gifts with 500 friends check the whole roster once, rotate stock and preserve the last copy', async t => {
  const f = setup(t);
  const ids = Array.from({ length: 500 }, (_, i) => String(1800000000 + i));
  f.ListSentInvites.friends = ids.map(gid => ({ friend: { gid, name: '同游伙伴' }, busy: 1 }));
  f.GetCardBook.cards = [item(one, 3)];
  f.GetFriendCardCounts = { count: 3, friends: ids.map((gid, i) => ({ gid, count: i === 498 ? 0 : 2, valid: true, unlocked: true })) };
  await f.configure({ autoGive: true });
  f.onWrite = (method, order) => {
    assert.equal(method, 'GiftCard');
    assert.equal(order.gid, ids[498]);
    const count = --f.GetCardBook.cards[0].count;
    f.GetFriendCardCounts.count = count;
    return { card: item(one, count), gifts: --f.GetDailyQuota.gifts };
  };
  await f.tick();
  assert.equal(f.calls.filter(m => m === 'ListSentInvites').length, 1);
  assert.equal(f.calls.filter(m => m === 'GetFriendCardCounts').length, 1);
  f.now += 305;
  await f.make().tick(() => true);
  assert.equal(f.writes.length, 1);
  f.GetFriendCardCounts.friends.reverse();
  for (let day = 0; day < 2; day++) {
    f.now += 86400;
    await f.tick();
  }
  assert.equal(f.writes.length, 2);
  assert.equal(f.GetCardBook.cards[0].count, 1);
});

test('duplicate gifts can yield fragments instead of a second copy only with a matching receipt and consumed mail', async t => {
  for (const mode of ['duplicate', 'late', 'wrong', 'empty', 'invalid', 'first']) {
    const f = setup(t);
    await f.configure({ autoReceive: true });
    if (mode !== 'first') f.GetCardBook.cards = [item(one)];
    f.GetCardInbox.messages = [message(1)];
    f.onWrite = () => {
      if (mode !== 'late') f.GetCardInbox.messages = [];
      return { card: item(mode === 'wrong' ? two : one, mode === 'first' ? 0 : 1),
        rewards: mode === 'empty' ? [] : [item(1010, mode === 'invalid' ? -1 : 8)] };
    };
    const out = await f.tick();
    assert.equal(Boolean(out.pending), mode !== 'duplicate', mode);
    if (mode === 'late') {
      f.GetCardInbox.messages = [];
      f.now += 35;
      await f.make().tick(() => true);
    }
    if (['duplicate', 'late'].includes(mode)) {
      const { recent, cards } = f.record();
      assert.deepEqual(recent.rewards, [{ id: 1010, name: '卡牌碎片·川蜀', count: '8' }]);
      assert.match(recent.message, /碎片/);
      assert.equal(cards.spent, 0);
      f.GetCardInbox.messages = [message(1)];
      f.now += 301;
      await f.tick();
    }
    assert.equal(f.writes.length, 1);
  }
});

test('a normal incoming card keeps the actual additional rewards reported with the transfer', async t => {
  const f = setup(t);
  f.GetCardInbox.messages = [message(1)];
  f.onWrite = () => ({ card: item(one), rewards: [item(730011, 1)] });
  const { mail } = await f.api.cards();
  const out = await f.action({ action: 'claimCard', ref: mail[0].ref });
  assert.deepEqual(out.travel.recent.rewards, [{ id: 730011, name: '麻到成功', count: '1' }]);
});
