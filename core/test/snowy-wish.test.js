'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'snowy-test-'));
process.env.FARM_DATA_DIR = data;
test.after(() => fs.rmSync(data, { recursive: true, force: true }));
const { Writer } = require('protobufjs');
const { createSnowyWish } = require('../src/services/snowy-wish');
const { defaults } = require('../src/services/snowy-wish-plan');
const { mainEndsAt, exchangeEndsAt } = require('../src/services/snowy-wish-summary');

const item = (id, count = 1) => ({ id, count });
const key = 'private-link-key';
const code = Buffer.from(Writer.create().uint32(8).int64(2026122204).uint32(18).string(key).finish()).toString('base64url');
const uid = '9007199254740995';

function setup(t) {
    const dir = fs.mkdtempSync(path.join(data, 'snowy-actions-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const s = {
        dir, time: Date.parse('2026-12-26T09:00:00+08:00'), socket: {}, reads: 0, writes: [], events: [],
        view: {
            phase: 'main', tickets: 230, starDust: 400,
            wish: { total: 19, daily: 9, progress: 9, limit: 300 },
            share: { score: 5, received: 0, limit: 3, canDaily: false, dailyClaimed: false, dailyReward: 0,
                links: [{ itemId: 771, uid, claimed: 0, limit: 3 }],
                tiers: [{ id: 1, threshold: 5, state: 2, rewards: [item(101628, 3)] }] },
            shop: [
                { id: 411, itemId: 200000, itemCount: 1, price: 388, limit: 1, bought: 0, available: true },
                { id: 417, itemId: 101628, itemCount: 1, price: 1, limit: 9999, bought: 18, available: true },
            ],
        },
        file: path.join(dir, 'game-actions', 'one.snowy20261222.json'),
    };
    const deps = {
        dir, now: () => s.time,
        ownership() {
            const connection = s.socket;
            return { account: 'one', key: 'one', connection, valid: () => connection === s.socket };
        },
        log: (...args) => s.events.push(args),
        async rpc(method, input) {
            const { view } = s;
            if (method === 'snapshot') {
                s.reads++;
                if (s.offline) throw new Error('offline');
                s.onRead?.();
                return structuredClone(view);
            }
            s.writes.push([method, input]);
            if (s.reply) return s.reply(method, input);
            const base = { rewards: [], costs: [] };
            switch (method) {
                case 'milestones':
                    view.share.tiers[0].state = 3;
                    return { ...base, claimed: [1], rewards: [item(101628, 3)] };
                case 'daily':
                    Object.assign(view.share, { canDaily: false, dailyClaimed: true });
                    return { ...base, score: 2 };
                case 'draw': {
                    const count = input.count;
                    view.tickets -= 10 * count;
                    view.wish.total += count;
                    view.wish.daily += count;
                    const special = Math.floor((view.wish.progress + count) / 10);
                    view.wish.progress = (view.wish.progress + count) % 10;
                    return { costs: [item(1056, 10 * count)], total: view.wish.total, special,
                        progress: view.wish.progress, rewards: [item(1055, 2), item(1055)] };
                }
                case 'share': return { ...base, code };
                case 'resolve':
                    view.share.received++;
                    return { ...base, result: 2, score: 5 };
                case 'exchange': {
                    const row = view.shop.find(r => r.id === input.id);
                    view.starDust -= row.price;
                    row.bought++;
                    return { costs: [item(1055, row.price)], rewards: [item(row.itemId)] };
                }
                default: throw new Error('unexpected');
            }
        },
    };
    s.restart = () => { s.service = createSnowyWish(deps); };
    s.restart();
    s.set = async (policy, acceptCost = true) => s.service.configure({
        revision: (await s.service.panel()).revision, policy: { ...defaults, ...policy }, acceptCost,
    });
    s.act = async (action, extra = {}) => s.service.action({ stamp: (await s.service.panel()).stamp, action, ...extra }, () => true);
    s.tick = () => { s.restart(); return s.service.tick(); };
    return s;
}

test('默认关闭不读游戏。手动单抽及十连含特殊奖励，不额外扣券，消费回执进今日事件', async t => {
    const s = setup(t);
    await s.service.tick();
    assert.equal(s.reads, 0);
    assert.equal(s.service.nextAt(), Infinity);
    const result = await s.act('draw', { count: 1 });
    assert.match(result.message, /特殊祈愿 1 次.*星尘 × 3/);
    assert.equal(result.tickets, 220);
    assert.deepEqual(result.pending, []);
    await s.act('draw', { count: 10 });
    assert.deepEqual(s.writes, [['draw', { count: 1 }], ['draw', { count: 10 }]]);
    assert.deepEqual(s.events.map(e => e.slice(0, 2)), [['snow_draw', 1], ['snow_draw', 10]]);
});

test('分享只允许当前礼包实例，分享码、好友令牌和完整 UID 不落盘，重复领取不下发', async t => {
    const s = setup(t);
    const p = await s.service.panel();
    assert.ok(!JSON.stringify(p).includes(uid));
    await assert.rejects(s.act('share', { ref: uid }), /不匹配/);
    const r = await s.act('share', { ref: p.share.links[0].ref });
    assert.equal(r.shareCode, code);
    assert.equal((await s.service.panel()).shareCode, undefined);
    assert.deepEqual(s.writes[0], ['share', { itemId: 771, uid }]);
    assert.equal(s.events.length, 0);
    await assert.rejects(s.act('resolve', { code: 'bad' }), /分享码/);
    assert.match((await s.act('resolve', { code })).message, /福气/);
    s.restart();
    await assert.rejects(s.act('resolve', { code }), /已经使用/);
    const file = fs.readFileSync(s.file, 'utf8');
    for (const value of [code, key, uid]) assert.ok(!file.includes(value));
    assert.equal(s.events.length, 1);
    assert.equal(s.writes.length, 2);
});

test('好友已领、领完、日上限都不是成功，处理中阻止重复领取', async t => {
    const s = setup(t);
    for (const result of [3, 4, 5]) {
        s.reply = () => ({ result, costs: [], rewards: [], score: 0 });
        const r = await s.act('resolve', { code });
        assert.equal(r.pending.length, result === 5 ? 1 : 0);
    }
    await assert.rejects(s.act('resolve', { code }), /待核对/);
    assert.equal(s.events.length, 0);
});

test('免费托管只领当前可领取档位和有效每日奖励。单次巡查只写一次', async t => {
    const s = setup(t);
    await s.set({ claim: true });
    s.view.share.score = 4;
    await s.tick();
    assert.equal(s.writes.length, 0);
    Object.assign(s.view.share, { score: 5, canDaily: true, dailyReward: 2 });
    await s.tick();
    assert.deepEqual(s.writes, [['milestones', {}]]);
    await s.tick();
    await s.tick();
    assert.deepEqual(s.writes, [['milestones', {}], ['daily', {}]]);
    assert.equal(s.events.length, 2);
});

test('消耗托管须明确同意。每日额度持久化，次日重算且遵守保留量', async t => {
    const s = setup(t);
    await assert.rejects(s.set({ draw: 1 }, false), /确认/);
    await assert.rejects(s.set({ draw: 10, maxTickets: 10 }), /托管/);
    await assert.rejects(s.set({ exchangeId: 417 }), /托管/);
    await s.set({ draw: 10, reserveTickets: 50 });
    await s.tick();
    await s.tick();
    assert.equal(s.writes.length, 1);
    assert.match((await s.service.panel()).next, /额度/);
    s.time += 86400000;
    await s.tick();
    assert.equal(s.writes.length, 1);
    s.view.tickets = 150;
    await s.tick();
    assert.equal(s.view.tickets, 50);
    assert.equal(s.events.length, 2);
    s.offline = true;
    const stopped = await s.set({});
    assert.equal(stopped.policy.draw, 0);
    assert.equal(s.service.nextAt(), Infinity);
});

test('托管只换已选的一件，主期结束后仍可兑换。种子礼包只能手动，禁止钻石和新报价', async t => {
    const s = setup(t);
    await s.set({ exchangeId: 411, reserveDust: 13 });
    await s.tick();
    assert.equal(s.writes.length, 0);
    s.view.starDust++;
    s.time = mainEndsAt;
    s.view.phase = 'exchange';
    await s.tick();
    assert.equal((await s.service.panel()).policy.exchangeId, 0);
    await s.tick();
    await assert.rejects(s.act('draw', { count: 1 }), /不匹配/);
    await assert.rejects(s.act('exchange', { id: 410 }), /不匹配/);
    await s.act('exchange', { id: 417 });
    s.view.shop[1].price = 2;
    await assert.rejects(s.act('exchange', { id: 417 }), /报价/);
    assert.deepEqual(s.writes, [['exchange', { id: 411, count: 1 }], ['exchange', { id: 417, count: 1 }]]);
    s.time = exchangeEndsAt;
    const before = s.reads;
    await s.tick();
    assert.equal((await s.service.panel()).phase, '');
    assert.equal(s.service.nextAt(), Infinity);
    assert.equal(s.reads, before);
});

test('超时先落盘占用，重启、重新开启、冲突的手动按钮都不重放，独立领奖仍可进行', async t => {
    const s = setup(t);
    await s.set({ draw: 1, maxTickets: 10 });
    let held;
    s.reply = () => {
        held = JSON.parse(fs.readFileSync(s.file, 'utf8'));
        throw new Error('unknown');
    };
    await s.tick();
    assert.equal(held.budget.used, 10);
    assert.equal(held.holds.draw.total, 19);
    s.reply = null;
    await s.set({});
    await s.set({ draw: 1, maxTickets: 10, claim: true });
    await s.tick();
    await assert.rejects(s.act('draw', { count: 10 }), /待核对/);
    s.view.tickets -= 10;
    await s.tick();
    assert.equal((await s.service.panel()).pending.length, 1);
    s.view.wish.total++;
    await s.tick();
    assert.equal((await s.service.panel()).pending.length, 0);
    assert.equal(s.writes.length, 2);
    assert.deepEqual(s.events.map(e => e[0]), ['snow_milestones']);
});

test('错误币种、空档位和错收据不会计收益。未能核对时不会因超时释放', async t => {
    const s = setup(t);
    s.reply = () => ({ total: 20, progress: 0, special: 1, rewards: [item(1055)], costs: [item(1004, 10)] });
    assert.equal((await s.act('draw', { count: 1 })).pending.length, 1);
    s.time += 86400000;
    s.reply = () => ({ claimed: [], rewards: [item(101628, 3)], costs: [] });
    assert.equal((await s.act('milestones')).pending.length, 2);
    s.reply = () => ({ rewards: [item(101628)], costs: [item(1004)] });
    assert.equal((await s.act('exchange', { id: 417 })).pending.length, 3);
    assert.equal(s.events.length, 0);
});

test('明确拒绝返还预占并延迟，其他目标仍能调度，未发送不丢当天券数', async t => {
    const s = setup(t);
    await s.set({ draw: 10, exchangeId: 411 });
    s.reply = () => { throw Object.assign(new Error('failed'), { isServerBusinessError: true, serverErrorCode: 11 }); };
    await s.tick();
    assert.equal(JSON.parse(fs.readFileSync(s.file)).budget.used, 0);
    s.reply = null;
    await s.tick();
    assert.equal(s.writes[1][0], 'exchange');
    s.time += 600001;
    await s.tick();
    assert.equal(s.events.length, 2);
});

test('余额未知、次数不足、无可用礼包时拦截。未读到服务端资格不猜测', async t => {
    const s = setup(t);
    s.view.wish.daily = s.view.wish.total = 300;
    s.view.share.links[0].claimed = 3;
    s.view.share.received = 3;
    s.view.starDust = null;
    for (const args of [['draw', { count: 1 }], ['daily'], ['exchange', { id: 417 }], ['resolve', { code }]])
        await assert.rejects(s.act(...args));
    await assert.rejects(s.act('share', { ref: (await s.service.panel()).share.links[0].ref }));
    assert.equal(s.writes.length, 0);
});

test('确认绑定原连接、报价、时限和一次请求，暂停和切号不能提交', async t => {
    const s = setup(t);
    const body = async () => ({ action: 'draw', count: 1, stamp: (await s.service.panel()).stamp });
    let request = await body();
    s.view.tickets++;
    await assert.rejects(s.service.action(request), /变化/);
    await assert.rejects(s.service.action(request), /过期/);
    request = await body();
    s.time += 120001;
    await assert.rejects(s.service.action(request), /过期/);
    request = await body();
    s.socket = {};
    await assert.rejects(s.service.action(request), /变化/);
    let paused = false;
    request = await body();
    s.onRead = () => { paused = true; };
    await assert.rejects(s.service.action(request, () => !paused), /运行状态/);
    assert.equal(s.writes.length, 0);
});

test('重入与断线不会重复提交。存档被破坏时拒绝重置', async t => {
    const s = setup(t);
    const stamp = (await s.service.panel()).stamp;
    const send = () => s.service.action({ stamp, action: 'draw', count: 10 });
    s.reply = () => { s.socket = {}; return {}; };
    const first = send();
    await assert.rejects(send(), /处理中/);
    await assert.rejects(first, /连接/);
    s.restart();
    assert.equal((await s.service.panel()).pending.length, 1);
    fs.writeFileSync(s.file, '{}');
    await assert.rejects(async () => s.service.panel(), /记录/);
    assert.equal(s.writes.length, 1);
});

test('十抽赠送的特殊结果单独核对，错回执不会按余额变化继续托管扣券', async t => {
    const s = setup(t);
    await s.set({ draw: 1 });
    s.reply = () => {
        s.view.wish.total++;
        s.view.tickets -= 10;
        return { costs: [item(1056, 10)], rewards: [item(1055)], total: 20, progress: 0, special: 0 };
    };
    await s.tick();
    await s.tick();
    const p = await s.service.panel();
    assert.equal(p.policy.draw, 0);
    assert.equal(p.usedTickets, 10);
    assert.equal(s.writes.length, 1);
    assert.equal(s.events.length, 0);
});

test('当天奖励请求迟至跨日，旧确认和旧额度均不适用', async t => {
    const s = setup(t);
    const stamp = (await s.service.panel()).stamp;
    s.onRead = () => { s.time += 86400000; };
    await assert.rejects(s.service.action({ action: 'milestones', stamp }), /变化/);
    assert.equal(s.writes.length, 0);
});

test('确认后修改附加支付参数无效，异常托管额度不写入', async t => {
    const s = setup(t);
    await assert.rejects(s.act('draw', { count: 1, pay: true }), /不匹配/);
    await assert.rejects(s.set({ draw: 1, maxTickets: 11 }), /额度/);
    assert.equal(s.writes.length, 0);
    assert.equal(fs.existsSync(s.file), false);
});
