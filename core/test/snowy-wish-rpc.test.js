'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { Writer } = require('protobufjs');
const { rpc, validCode, codeKey, offerFor } = require('../src/services/snowy-wish-rpc');

// Build independent wire fixtures. In particular selector 231 is a field
// number, not the encoded wire tag 1850. No account or network is used.
function packet(...fields) {
    const out = Writer.create();
    for (const [tag, value] of fields) {
        if (value === undefined) continue;
        if (Buffer.isBuffer(value)) out.uint32(tag * 8 + 2).bytes(value);
        else out.uint32(tag * 8).int64(value);
    }
    return Buffer.from(out.finish());
}

const text = value => Buffer.from(value);
const item = (id, count = 1) => packet([1, id], [2, count]);
const group = 2026122200;
const wish = group + 1;
const shop = group + 2;
const share = group + 4;
const drop = group + 5;
const uid = '9007199254740993';
const starts = 1798077600;
const mainEnd = 1799596799;
const exchangeEnd = 1799855999;
const active = () => starts * 1000;
const click = packet([1, share], [2, text('test-secret')]);
const ark = packet([1, 999], [2, text('private')], [3, text('hidden')], [4, 1], [5, click]);
const code = click.toString('base64url');
const offer = (id, reward, price, ...extra) => [1, packet([1, id], [2, item(reward)], [3, item(1055, price)],
    [4, id === 417 ? 9999 : 1], ...extra)];
const node = (id, type, end, ...body) => packet([1, packet([1, id], [2, id === group ? 0 : group],
    [3, type], [4, text('雪乡围炉')], [6, starts], [7, end], [20, 1])], ...body);
const list = packet([1, node(group, 1, exchangeEnd)]);
const shopNode = (...rows) => node(shop, 3, exchangeEnd, [102, packet(...rows)]);
const shareNode = (summary, ...links) => node(share, 24, mainEnd, [120, packet([1, summary], ...links)]);
const normalShop = shopNode(offer(417, 101628, 1, [5, 25]), offer(411, 200000, 388));

function read(children, { listing = list, now = active, assertCurrent, items = [], calls = [], rootEnd = exchangeEnd } = {}) {
    return rpc('snapshot', { assertCurrent }, {
        now,
        async send(service, method, bytes) {
            calls.push(method);
            assert.equal(service, 'gamepb.activitypb.ActivityService');
            if (method === 'List') {
                assert.equal(bytes.length, 0);
                return { body: listing };
            }
            assert.equal(method, 'GetGroup');
            assert.deepEqual(bytes, packet([1, group]));
            return { body: packet([1, node(group, 1, rootEnd, ...children.map(row => [2, row]))]) };
        },
        async getBag() {
            calls.push('Bag');
            if (items === null) throw new Error('bag unavailable');
            return { item_bag: { items } };
        },
    });
}

test('本期 List → GetGroup → 背包，逐项校验，保留大 UID、限购次数、无上限链接与未知福气', async () => {
    const calls = [];
    const tier = packet([1, 1], [2, 5], [3, item(101628, 3)], [4, 2]);
    const link = packet([1, 771], [2, uid], [3, 2]);
    const info = packet([3, packet([4, 3])], [5, tier]);
    const result = await read([
        normalShop, node(wish, 36, exchangeEnd, [133, packet([1, 14], [2, 4], [6, 9])]),
        node(drop, 6, mainEnd, [117, packet([1, packet([3, item(1056)], [5, 10], [6, 4])])]),
        shareNode(info, [2, link]),
    ], { calls, items: [
        { id: 1056, count: 10 }, { id: '1056', count: '4', expire_time: starts + 5 },
        { id: 1056, count: 999, is_locked: true }, { id: 1056, count: 999, expire_time: starts },
        { id: 1055, count: 32, expire_time: starts * 1000 + 1000 }, { id: 1055, count: 999, is_locked: true },
    ] });
    assert.deepEqual(calls, ['List', 'GetGroup', 'Bag']);
    assert.deepEqual(result, {
        phase: 'main', tickets: 14, starDust: 32, drop: { count: 4, limit: 10 },
        wish: { total: 14, daily: 9, progress: 4, limit: 300 },
        share: {
            score: null, dailyReward: null, dailyClaimed: false, received: 0, limit: 3, canDaily: false,
            links: [{ itemId: 771, uid, claimed: 2, limit: 0 }],
            tiers: [{ id: 1, threshold: 5, state: 2, rewards: [{ id: 101628, count: 3 }] }],
        },
        shop: [
            { id: 411, itemId: 200000, itemCount: 1, price: 388, limit: 1, bought: 0, available: true },
            { id: 417, itemId: 101628, itemCount: 1, price: 1, limit: 9999, bought: 25, available: true },
        ],
    });
});

test('错期、重复、畸形的子项单独停用，背包失败不会抹去活动资格', async () => {
    const invalid = node(wish, 36, exchangeEnd, [133, Buffer.from([8, 128])]);
    const info = packet([2, 0], [3, packet([4, 3])], [8, packet([1, 1])]);
    const result = await read([invalid, normalShop, normalShop, shareNode(info)], { items: null });
    assert.equal(result.share.score, 0);
    assert.equal(result.share.canDaily, true);
    assert.equal(result.wish, undefined);
    assert.equal(result.shop, undefined);
    assert.equal(result.tickets, null);
    assert.equal(result.starDust, null);
    const mismatched = await read([node(wish, 35, exchangeEnd, [133, packet()]),
        node(share, 24, mainEnd + 1, [120, packet([1, info])])], { items: [
        { id: 1056, count: '9007199254740992' }, { id: 1055, count: '9007199254740991' }, { id: 1055, count: 1 },
    ] });
    assert.deepEqual(mismatched, { phase: 'main', tickets: null, starDust: null });
});

test('活动首次进入时允许明确存在的空祈愿体，损坏的档位仅暂停整批领奖', async () => {
    const tier = packet([1, 1], [2, 5], [3, item(101628)], [4, 2]);
    const bad = packet([1, 2], [2, 20], [3, item(80002, -1)], [4, 2]);
    const shareInfo = packet([3, packet([4, 3])], [5, tier], [5, bad], [6, 5]);
    const link = [2, packet([1, 771], [2, uid])];
    const result = await read([node(wish, 36, exchangeEnd, [133, packet()]), shareNode(shareInfo, link)]);
    assert.deepEqual(result.wish, { total: 0, daily: 0, progress: 0, limit: 300 });
    assert.deepEqual(result.share.tiers, []);
    assert.equal(result.share.links[0].uid, uid);
    assert.equal(result.share.canDaily, true);
});

test('已领每日、重复 UID、过期根活动、读请求之间切号和跨截止时间', async () => {
    const link = [2, packet([1, 771], [2, uid], [4, 3])];
    const result = await read([shareNode(packet([3, packet([3, 1], [4, 3])], [6, 5]), link, link)]);
    assert.equal(result.share.canDaily, false);
    assert.equal(result.share.dailyClaimed, true);
    assert.deepEqual(result.share.links, []);
    const calls = [];
    await read([], { calls, listing: packet([1, node(group, 1, mainEnd)]) });
    assert.deepEqual(calls, ['List']);
    await read([], { calls, rootEnd: mainEnd });
    assert.deepEqual(calls, ['List', 'List', 'GetGroup']);
    for (const cutoff of [1, 2]) {
        const seen = [];
        const assertCurrent = () => { if (seen.length === cutoff) throw new Error('changed'); };
        await assert.rejects(read([], { calls: seen, assertCurrent }), /changed/);
        assert.equal(seen.length, cutoff);
    }
    const log = [];
    const stale = await read([], { calls: log, now: () => (mainEnd + log.length) * 1000 });
    assert.equal(stale.phase, '');
    assert.deepEqual(log, ['List']);
});

test('只允许明确的星尘报价，过滤钻石、错价、组合成本、多物品与重复商品', async () => {
    const { shop: rows } = await read([shopNode(
        offer(410, 1056, 3), offer(411, 200000, 387), offer(412, 610314, 38, [3, item(1004)]),
        offer(413, 204014, 28, [9, 1]), offer(414, 2170, 18, [2, item(2170)]),
        offer(415, 401014, 18, [17, 1]), offer(416, 501001, 18), offer(416, 501001, 18),
        offer(417, 101628, 1, [18, 1]),
    )]);
    assert.deepEqual(rows.map(row => [row.id, row.available]), [[417, false]]);
    for (const condition of [[5, 1], [11, 2], [13, item(1004)], [14, 1], [15, item(1004)]]) {
        const view = await read([shopNode(offer(411, 200000, 388, condition))]);
        assert.equal(view.shop[0].available, false);
    }
    assert.equal(offerFor(410), undefined);
    assert.deepEqual(offerFor(414), { itemId: 2170, price: 18 });
});

test('延长期仅星尘兑换，开始前及活动结束后不发请求', async () => {
    const children = [normalShop, node(wish, 36, exchangeEnd, [133, packet()]),
        node(share, 24, exchangeEnd, [120, packet([1, packet()])])];
    const result = await read(children, { now: () => (mainEnd + 1) * 1000 });
    assert.equal(result.phase, 'exchange');
    assert.equal(result.shop.length, 2);
    assert.equal(result.tickets, null);
    assert.equal(result.wish, undefined);
    assert.equal(result.share, undefined);
    for (const at of [starts * 1000 - 1, (exchangeEnd + 1) * 1000]) {
        const calls = [];
        assert.equal((await read([], { calls, now: () => at })).phase, '');
        assert.deepEqual(calls, []);
    }
});

function operate(action, input, expected, body, now = active) {
    return rpc(action, input, { now, async send(service, method, bytes) {
        assert.equal(service, 'gamepb.activitypb.ActivityService');
        assert.equal(method, 'Operate');
        if (expected) assert.deepEqual(bytes, expected);
        return { body };
    } });
}

const wire = (id, command, field, payload) => packet([1, id], [2, command], [field, payload]);

test('大号礼包分享时颠倒链接中的 UID 与物品字段，生成精简分享码并同源去重', async () => {
    const card = ark.toString('base64url');
    assert.ok(validCode(code));
    assert.ok(validCode(card));
    assert.equal(codeKey(card), codeKey(code));
    const result = await operate('share', { itemId: 771, uid },
        wire(share, 70, 153, packet([1, uid], [2, 771])),
        wire(share, 70, 153, packet([1, ark], [2, 4])));
    assert.deepEqual(result, { code, score: 4, rewards: [], costs: [] });
    const reply = await operate('resolve', { code: card }, wire(share, 73, 156, packet([1, text('test-secret')])),
        wire(share, 73, 156, packet([1, 2], [4, 5], [7, share], [8, item(1056, 2)], [9, text('test-secret')])));
    assert.deepEqual(reply, { result: 2, score: 5, rewards: [{ id: 1056, count: 2 }], costs: [] });
    for (const value of [0, 1, 3, 4, 5]) {
        const response = await operate('resolve', { code }, null, wire(share, 73, 156, packet([1, value])));
        assert.equal(response.result, value);
    }
});

test('每日、里程碑均发送当期空消息，解析合并领奖与拆分奖励', async () => {
    const daily = await operate('daily', {}, wire(share, 74, 157, packet()),
        wire(share, 74, 157, packet([1, item(1056)], [2, 2])));
    assert.deepEqual(daily, { score: 2, rewards: [{ id: 1056, count: 1 }], costs: [] });
    const awards = await operate('milestones', {}, wire(share, 71, 154, packet()),
        wire(share, 71, 154, packet([1, Buffer.from([1, 2])], [2, item(101628, 2)], [2, item(101628)])));
    assert.deepEqual(awards, { claimed: [1, 2], rewards: [{ id: 101628, count: 2 }, { id: 101628, count: 1 }], costs: [] });
});

test('祈愿 231 独立核对普通和特殊结果，掉落不重复计，兑换只用实收与实扣', async () => {
    const draw = await operate('draw', { count: 10 }, wire(wish, 106, 231, packet([1, 10])),
        wire(wish, 106, 231, packet([1, packet([1, item(1055, 20)])], [2, packet([1, item(2170)])],
            [3, item(1055, 20)], [4, item(1056, 100)], [6, 14], [7, 4], [9, packet([2, 1056], [3, 100], [6, 1])])));
    assert.deepEqual(draw, { rewards: [{ id: 1055, count: 20 }, { id: 2170, count: 1 }],
        costs: [{ id: 1056, count: 100 }], total: 14, progress: 4, special: 1 });
    const order = { id: 417, count: 1 };
    const exchange = await operate('exchange', order, wire(shop, 1, 101, packet([1, 417], [2, 1])),
        wire(shop, 1, 101, packet([1, item(101628)], [2, item(1055)])), () => exchangeEnd * 1000);
    assert.deepEqual(exchange, { rewards: [{ id: 101628, count: 1 }], costs: [{ id: 1055, count: 1 }] });
    assert.deepEqual(await operate('exchange', order, null, wire(shop, 1, 101, packet())),
        { rewards: [], costs: [] });
});

test('跨期、参数增改、错码、格式不确定和钻石商品全部零发送', async () => {
    let sent = 0;
    const send = async () => { sent++; };
    const reject = (method, input, now = active) => assert.rejects(
        rpc(method, input, { send, now }), { isLocalRequestRejection: true });
    for (const bad of [null, '', '/invalid/code?gift=1', 'test-secret', 'X'.repeat(4100),
        packet([1, share + 1], [2, text('bad')]).toString('base64url'),
        packet([1, share], [2, text('a')], [2, text('b')]).toString('base64url'),
        packet([1, share], [2, text('token')], [5, packet([1, shop], [2, text('token')])]).toString('base64url')]) {
        assert.equal(validCode(bad), false);
        assert.equal(codeKey(bad), '');
        await reject('resolve', { code: bad });
    }
    await reject('exchange', { id: 410, count: 1 });
    await reject('exchange', { id: 417, count: 2 });
    await reject('share', { itemId: 771, uid: 77 });
    await reject('share', { itemId: 771, uid: '9223372036854775808' });
    await reject('daily', { cmd: 72 });
    await reject('draw', { count: 2 });
    await reject('logs', {});
    await reject('constructor', {});
    await reject('draw', { count: 1 }, () => (mainEnd + 1) * 1000);
    await reject('share', { itemId: 771, uid }, () => (mainEnd + 1) * 1000);
    await reject('exchange', { id: 417, count: 1 }, () => (exchangeEnd + 1) * 1000);
    assert.equal(sent, 0);
});

test('错活动、旧命令、错选择器、冲突选择器、异常费用、越界奖励和错回码无法确认', async () => {
    for (const body of [
        wire(share - 1, 74, 157, packet()), wire(share, 73, 157, packet()), wire(share, 74, 154, packet()),
        packet([1, share], [2, 74], [157, packet()], [154, packet()]),
        wire(share, 74, 157, packet([1, item(1056, '9007199254740993')])),
    ]) await assert.rejects(operate('daily', {}, null, body));
    for (const extra of [[5, 1], [9, packet([2, 1004])]]) {
        await assert.rejects(operate('draw', { count: 1 }, null, wire(wish, 106, 231, packet([6, 1], extra))));
    }
    for (const extra of [[7, wish], [9, text('different')]]) {
        await assert.rejects(operate('resolve', { code }, null, wire(share, 73, 156, packet([1, 2], extra))));
    }
});
