'use strict';

const { randomUUID } = require('node:crypto');
const { createFeatureJournal, fingerprint, isInt } = require('./feature-journal');
const { snowyWishPhase, snowyItemName, startsAt, mainEndsAt, exchangeEndsAt } = require('./snowy-wish-summary');
const { day, defaults, labels, refOf, validPolicy, hasJobs, choices, scheduled, verified, advanced } = require('./snowy-wish-plan');

function refuse(message) {
    throw Object.assign(new Error(message), { publicMessage: message });
}

const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function validHold(action, h) {
    if (!isInt(h?.day) || typeof h.auto !== 'boolean') return false;
    switch (action) {
        case 'daily': return true;
        case 'milestones': return Array.isArray(h.tiers) && h.tiers.length > 0 && h.tiers.every(id => isInt(id, 1, 4));
        case 'share': return hash(h.ref) && isInt(h.claimed);
        case 'resolve': return hash(h.key) && isInt(h.received);
        case 'draw': return [1, 10].includes(h.count) && isInt(h.total) && isInt(h.balance, h.count * 10);
        case 'exchange': return isInt(h.id, 411, 417) && isInt(h.bought) && isInt(h.price, 1) && isInt(h.balance, h.price);
        default: return false;
    }
}

const schema = {
    bindConnection: true,
    initial: () => ({ policy: { ...defaults }, budget: { day: 0, used: 0 }, holds: {}, retry: {}, received: [], recent: null }),
    active: r => hasJobs(r.policy) || Object.keys(r.holds).length > 0,
    validate: r => validPolicy(r.policy) && isInt(r.budget?.day) && isInt(r.budget.used, 0, 3000)
        && r.budget.used % 10 === 0 && Array.isArray(r.received) && r.received.length <= 128 && r.received.every(hash)
        && r.holds?.constructor === Object && Object.entries(r.holds).every(([key, hold]) => validHold(key, hold))
        && r.retry?.constructor === Object && Object.entries(r.retry).every(([key, at]) => Object.hasOwn(labels, key) && isInt(at))
        && (r.recent === null || (isInt(r.recent?.at) && typeof r.recent.message === 'string' && r.recent.message.length <= 500)),
    diagnose: () => 'SNOWY_WISH',
};

function summarize(ui, reply) {
    const parts = [ui.action === 'share' ? '分享码已生成，请复制给好友' : `${ui.label}已确认`];
    if (reply.special) parts.push(`含特殊祈愿 ${reply.special} 次`);
    if (reply.score) parts.push(`福气 +${reply.score}`);
    const items = new Map();
    for (const row of reply.rewards || []) items.set(row.id, (items.get(row.id) || 0n) + BigInt(row.count));
    if (items.size) parts.push(`获得${[...items].map(([id, count]) => `${snowyItemName(id)} × ${count}`).join('、')}`);
    return parts.join('，');
}

function saveResult(ctx, message) {
    const { record } = ctx;
    record.recent = { at: ctx.now(), message: message.length > 500 ? `${message.slice(0, 495)}…` : message };
    record.revision++;
    ctx.save();
}

// The server enforces the daily quota. Keep a bounded local history even
// when the same account also uses other clients to collect gifts.
function remember(record, key) {
    if (record.received.includes(key)) return;
    record.received.push(key);
    if (record.received.length > 128) record.received.shift();
}

function reconcile(ctx, view) {
    const { record } = ctx;
    const today = day(ctx.now());
    let changed = false;
    for (const [action, hold] of Object.entries(record.holds)) {
        if (!advanced(action, hold, view, today)) continue;
        if (action === 'exchange' && record.policy.exchangeId === hold.id) record.policy.exchangeId = 0;
        if (action === 'resolve') remember(record, hold.key);
        delete record.holds[action];
        changed = true;
    }
    if (changed) {
        // Read-back can lift a guard, but cannot manufacture a reward receipt.
        record.revision++;
        ctx.save();
    }
}

function select(ctx, view, rows, body) {
    const { action, id, count, ref, code } = body;
    const entry = rows.find(({ ui }) => ui.action === action && ui.count === count && ui.id === id && ui.ref === ref);
    const argument = { draw: 'count', resolve: 'code', share: 'ref', exchange: 'id' }[action];
    const allowed = ['action', 'stamp', argument];
    if (!entry || Object.keys(body).some(k => !allowed.includes(k))) refuse('操作参数不匹配，请刷新');
    if (!entry.ui.enabled) refuse(entry.ui.reason);
    if (action === 'resolve') {
        const token = require('./snowy-wish-rpc').codeKey(code);
        if (!token) refuse('请填写本期雪乡分享码');
        const key = fingerprint(token);
        if (ctx.record.received.includes(key)) refuse('该分享码已经使用过');
        entry.facts.key = key;
        entry.input = { code };
    }
    return entry;
}

function createSnowyWish(deps = {}) {
    const run = createFeatureJournal('snowy20261222', {
        ...deps, rpc: deps.rpc || ((...args) => require('./snowy-wish-rpc').rpc(...args)),
    });
    const log = deps.log || ((...args) => require('./automation-observability').logActivityAction(...args));
    const clock = deps.now || (() => require('../utils/utils').getServerTimeMs());
    const stamps = new Map();
    let due = 0;

    function schedule(record, delay) {
        const at = clock();
        const end = record.policy.exchangeId || record.holds.exchange ? exchangeEndsAt : mainEndsAt;
        due = schema.active(record) && at < end ? Date.now() + Math.min(end - at, delay) : Infinity;
    }

    async function read(ctx) {
        const start = ctx.now();
        const phase = snowyWishPhase(start);
        const empty = { phase: '', tickets: null, starDust: null };
        if (!phase) return empty;
        let view;
        try {
            view = await ctx.read('snapshot', { assertCurrent: ctx.assertCurrent });
        } catch {
            ctx.assertCurrent();
            return empty;
        }
        const at = ctx.now();
        if (view?.phase !== phase || snowyWishPhase(at) !== phase || day(start) !== day(at)) return empty;
        reconcile(ctx, view);
        return view;
    }

    function signature(ctx, view) {
        return fingerprint([ctx.revision(), day(ctx.now()), view]);
    }

    function render(ctx, view, message, shareCode) {
        const { record } = ctx;
        const actions = choices(ctx, view);
        const pending = Object.keys(record.holds).map(type => `${labels[type]}待核对，暂停重复提交`);
        const { share, shop } = view;
        const phase = snowyWishPhase(ctx.now());
        const stamp = view.phase ? fingerprint(randomUUID()) : '';
        if (stamp) {
            if (stamps.size >= 64) stamps.delete(stamps.keys().next().value);
            stamps.set(stamp, { signature: signature(ctx, view), issued: ctx.now() });
        }
        const suggested = actions.find(r => r.ui.enabled && !['share', 'resolve'].includes(r.ui.action));
        const next = !view.phase ? phase ? '活动数据暂不可用，请刷新核对' : '当前不在活动期间'
            : scheduled(ctx, view, actions).next || pending[0] || suggested?.ui.label
                || (phase === 'main' ? '收获冰雕作物积攒祈愿券，或查看好友礼包' : '兑换期内可用星尘兑换，余量保留');
        return {
            phase, stamp, revision: ctx.revision(),
            policy: phase === 'main' ? { ...record.policy } : { ...record.policy, draw: 0, claim: false },
            usedTickets: record.budget.day === day(ctx.now()) ? record.budget.used : 0,
            tickets: view.tickets, starDust: view.starDust, drop: view.drop, wish: view.wish, next,
            share: share && { ...share,
                links: share.links.map(link => ({ ref: refOf(ctx.readScope, link), claimed: link.claimed, limit: link.limit })),
                tiers: share.tiers.map(t => ({ ...t, rewards: t.rewards.map(r => ({ ...r, name: snowyItemName(r.id) })) })),
            },
            shop: shop?.map(row => ({ ...row, name: snowyItemName(row.itemId) })),
            actions: actions.map(r => r.ui), pending, recent: record.recent,
            message: message || (!view.phase ? next : undefined), ...(shareCode && { shareCode }),
        };
    }

    async function perform(ctx, view, entry, auto) {
        const { ui, facts, input } = entry;
        const { action } = ui;
        const { record } = ctx;
        const now = ctx.now();
        if (!view.phase || view.phase !== snowyWishPhase(now)) refuse('活动阶段已变化，请刷新');
        const today = day(now);
        const ticketCost = auto && action === 'draw' ? ui.count * 10 : 0;
        if (ticketCost) {
            if (record.budget.day > today) refuse('服务器日期异常，暂缓自动消耗');
            if (record.budget.day < today) record.budget = { day: today, used: 0 };
            record.budget.used += ticketCost;
            if (record.budget.used > record.policy.maxTickets) refuse('今日托管券额度不足');
        }
        // ctx.write persists both the hold and the reservation before transport.
        const hold = { ...facts, day: today, auto };
        delete hold.awards;
        record.holds[action] = hold;
        record.revision++;
        // A connection change after dispatch can interrupt the normal exit.
        // Wake for read-back even if this was a manual action with automation off.
        schedule(record, 60000);
        const result = await ctx.write(action, input);
        const reply = result.reply;
        let message;
        let code;
        let confirmed = false;
        if (result.unsent || result.rejected) {
            delete record.holds[action];
            record.budget.used -= ticketCost;
            record.retry[action] = ctx.now() + 600000;
            message = labels[action] + (result.unsent ? '未发送，稍后可重试' : `被服务器拒绝（${result.rejected}），请检查条件`);
        } else if (action === 'resolve' && [1, 3, 4].includes(reply?.result)
            && !reply.score && !reply.rewards?.length && !reply.costs?.length) {
            delete record.holds.resolve;
            if (reply.result === 1) remember(record, facts.key);
            message = { 1: '已领过这份礼包', 3: '该礼包已领完', 4: '今日领取已达上限' }[reply.result];
        } else if (verified(action, facts, reply)) {
            confirmed = true;
            if (action === 'share') {
                code = reply.code;
                delete record.holds.share;
            }
            if (action === 'exchange' && record.policy.exchangeId === facts.id) record.policy.exchangeId = 0;
            if (action === 'resolve') remember(record, facts.key);
            message = summarize(ui, reply);
        } else {
            // An incompatible charge or award can indicate a contract change.
            // Stop the affected spending rule even if balances later move.
            if (auto && reply && action === 'draw') record.policy.draw = 0;
            if (auto && reply && action === 'exchange') record.policy.exchangeId = 0;
            message = `${labels[action]}结果未确认，等待刷新核对，暂不重复提交`;
        }
        saveResult(ctx, message);
        if (confirmed && action !== 'share') {
            const count = ui.count || reply.claimed?.length || 1;
            log(`snow_${action}`, count, { id: randomUUID(), at: ctx.now() });
        }
        const pending = Boolean(record.holds[action]);
        const after = await read(ctx);
        if (!confirmed && pending && !record.holds[action]) {
            message = `${labels[action]}状态已变化，缺少完整回执，未计入收益`;
            saveResult(ctx, message);
        }
        schedule(record, confirmed ? 15000 : 60000);
        return auto ? { confirmed } : render(ctx, after, message, code);
    }

    function panel() {
        return run(schema, async ctx => render(ctx, await read(ctx)));
    }

    function configure(body) {
        return run(schema, async ctx => {
            const p = body?.policy;
            if (!validPolicy(p)) refuse('请检查托管目标、保留量和每日券额度');
            if (body.revision !== ctx.revision()) refuse('账号或设置已变化，请刷新');
            if ((p.draw || p.exchangeId) && body.acceptCost !== true) refuse('开启自动消耗前请确认额度和目标');
            const phase = snowyWishPhase(ctx.now());
            if ((!phase && hasJobs(p)) || (phase !== 'main' && (p.draw || p.claim))) refuse('当前阶段不能开启该托管');
            ctx.update(body, { ...p });
            schedule(ctx.record, 5000);
            return render(ctx, await read(ctx), hasJobs(p) ? '托管设置已保存' : '雪乡托管已关闭');
        });
    }

    function action(body, current) {
        return run({ ...schema, active: () => true }, async ctx => {
            const issued = stamps.get(body?.stamp);
            stamps.delete(body?.stamp);
            if (!issued || ctx.now() - issued.issued > 120000) refuse('操作确认已过期，请刷新');
            const view = await read(ctx);
            if (!view.phase || issued.signature !== signature(ctx, view) || ctx.now() < issued.issued
                || ctx.now() - issued.issued > 120000) refuse('活动进度、账号或报价已变化，请刷新确认');
            return perform(ctx, view, select(ctx, view, choices(ctx, view), body), false);
        }, current);
    }

    async function tick(current = () => true) {
        const now = clock();
        if (!snowyWishPhase(now) || Date.now() < due || !current()) return;
        due = Date.now() + 60000;
        const result = await run(schema, async ctx => {
            const view = await read(ctx);
            const { row } = scheduled(ctx, view, choices(ctx, view));
            if (row) return perform(ctx, view, row, true);
            schedule(ctx.record, 300000);
            return { confirmed: false };
        }, current);
        if (result === null) due = Infinity;
        return result;
    }

    function nextAt() {
        const now = clock();
        if (!isInt(now) || now >= exchangeEndsAt) return Infinity;
        return now < startsAt ? Date.now() + startsAt - now : due || Date.now();
    }

    return { panel, configure, action, tick, nextAt };
}

module.exports = { createSnowyWish, ...createSnowyWish() };
