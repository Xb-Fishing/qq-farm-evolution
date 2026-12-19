'use strict';

const { createFeatureJournal, isInt, fingerprint } = require('./feature-journal');

const actions = ['claim', 'answer', 'season'];
const disabled = () => ({ claim: false, answer: false, season: false });
const active = record => actions.some(key => record.policy[key]);
const policyValid = p => p && Object.keys(p).length === 3 && actions.every(k => typeof p[k] === 'boolean');
const journalOptions = {
  initial: () => ({ policy: disabled(), receipts: {} }), bindConnection: true, active,
  validate: r => policyValid(r.policy) && r.receipts && typeof r.receipts === 'object' && !Array.isArray(r.receipts)
    && Object.entries(r.receipts).every(([key, row]) => /^[a-f0-9]{64}$/.test(key) && isInt(row?.at, 1, 10000000000)
      && ['sent', 'claimed', 'wrong', 'rejected'].includes(row.status) && isInt(row.end, 0, 10000000000)),
};

// The wire includes a numeric event and its rewards, not a correct option.
// Bind the reviewed wording and answer order to this exact reward window.
const quizzes = new Map([
  [404, [1795276800, 1795881599, 26038, 'B.腌腊肉、做香肠', '8f8764576a1209a5de0e937ae5846d36180bcbdb657415c98ed19764dfb0dc75']],
  [405, [1796572800, 1797177599, 26084, 'D.天气更冷、下雪的可能性更大', '712b546bc93eb52f9d008055c9a19849f18b5bc31fcb2258691f22de1de7eef1']],
  [406, [1797868800, 1798473599, 26086, 'A.汤圆', '189ae486c8741114df2d0e6044dd9df0c0f01b2517f4a920197f0e262d8e957b']],
  [407, [1799078400, 1799683199, 21394, 'A.梅花', '343e839a339d0338b782eeaec1d9110149779378fd1969e913d59bca916f7158']],
  [408, [1799942400, 1800374399, 20441, 'A.腊八粥', '2d316e7836063a042e1f24406b27154e5d3b71b75182ea727e06a9fe5f052b19']],
  [409, [1800374400, 1800979199, 21467, 'B.最后一个', '8c5c334b2c6a674e1b0e68a47d1538bacbdbc517b7398116f16ab02006926cdf']],
]);
function checkedOption(row) {
  const quiz = quizzes.get(row.id);
  if (!quiz || new Set(row.wrongOptions).size !== row.wrongOptions.length
    || row.wrongOptions.some(index => !isInt(index, 0, row.options.length - 1))) return -1;
  const [start, end, seed, answer, hash] = quiz;
  if (start !== row.startTime || end !== row.endTime || fingerprint([row.question, row.options]) !== hash) return -1;
  const matches = (list, count) => list.length === 2
    && list.some(x => x.id === seed && x.count === String(count))
    && list.some(x => x.id === 1002 && x.count === String(count * 10));
  if (!matches(row.questionRewards, 10) || !matches(row.rewards, 20)) return -1;
  const option = row.options.indexOf(answer);
  return row.wrongOptions.includes(option) ? -1 : option;
}
function refuse(text) {
  throw Object.assign(new Error(text), { code: 'FESTIVAL_CHANGED', business: true });
}
function keyOf(action, row) {
  // Server season ids identify one album. A changed reward list, login,
  // restarted worker or extended closing time cannot authorize another write.
  return fingerprint([action, row.id]);
}
function proof(revision, action, row) {
  const quiz = action === 'answer';
  return fingerprint([revision, keyOf(action, row), row.startTime, row.endTime, quiz ? row.questionRewards : row.rewards,
    ...(quiz ? [row.question, row.options, row.wrongOptions] : [])]);
}
function scheduleDelay(state) {
  const upcoming = state.events.filter(x => x.startTime > state.serverTime).map(x => x.startTime - state.serverTime);
  return Math.max(10, Math.min(1800, ...upcoming)) * 1000;
}

function createFestivalRewards({ getSolarCalendar, operateSolarCalendar }, deps = {}) {
  const run = createFeatureJournal('festival', deps);
  const clock = deps.now || Date.now;
  let due = 0;
  let connection;
  function nextAt(link) {
    if (link !== connection) {
      connection = link;
      due = clock() + 3000;
    }
    return due;
  }
  function options(ctx, input) {
    return { ...deps, ...input, managed: false, now: clock, beforeSend: undefined,
      isReady: () => {
        ctx.assertCurrent();
        return input?.isReady?.() ?? deps.isReady?.() ?? true;
      } };
  }
  function review(ctx, calendar) {
    const { policy, receipts } = ctx.record;
    const revision = ctx.revision();
    const ready = [];
    const blocked = [];
    let changed = false;
    const now = calendar.serverTime;
    for (const [key, entry] of Object.entries(receipts)) {
      if (entry.end && entry.end < now - 86400 * 30) { delete receipts[key]; changed = true; }
    }
    const events = [...calendar.events].sort((a, b) => a.endTime - b.endTime || a.id - b.id);
    for (const action of actions) {
      for (const row of action === 'season' ? calendar.seasons : events) {
        const quiz = action === 'answer';
        const flag = quiz ? 'canAnswer' : 'canClaim';
        const mark = keyOf(action, row);
        const entry = receipts[mark];
        const claimed = action === 'season' ? row.claimed : quiz ? row.quizClaimed : row.directClaimed;
        const option = quiz ? checkedOption(row) : -1;
        if (quiz) row.quizVerified = option >= 0;
        if (entry && claimed && entry.status !== 'claimed') {
          entry.status = 'claimed';
          changed = true;
        }
        if (!row[flag]) continue;
        if (entry) {
          blocked.push({ name: row.name, action, status: entry.status });
          if (!['wrong', 'rejected'].includes(entry.status)) {
            row[flag] = false;
            continue;
          }
        }
        const stamp = proof(revision, action, row);
        row[quiz ? 'answerStamp' : 'claimStamp'] = stamp;
        if (!policy[action] || (quiz && option < 0) || entry) continue;
        ready.push({ action, input: { id: row.id, stamp, ...(quiz && { expectedQuestion: row.question, optionIndex: option }) } });
      }
    }
    if (changed) ctx.save();
    return { ready, panel: { ...calendar, automation: { policy, revision, blocked } } };
  }

  async function perform(ctx, action, input, calendar, opts, automatic) {
    let saved;
    const result = await operateSolarCalendar(action, input, {
      ...opts, freshState: calendar,
      beforeSend(step, row) {
        ctx.assertCurrent();
        if (input.stamp !== proof(ctx.revision(), step, row)) refuse('节令、奖励或账号已变化，请重新查询');
        if (automatic && (!ctx.record.policy[step] || (step === 'answer' && checkedOption(row) !== input.optionIndex)))
          refuse('托管目标已变化');
        const now = Math.floor(clock() / 1000);
        if (Math.abs(now - calendar.serverTime) > 90 || (step !== 'season' && (now < row.startTime || now + 2 >= row.endTime)))
          refuse('已离开节令开放时间，请重新查询');
        saved = keyOf(step, row);
        const prior = ctx.record.receipts[saved];
        if (prior && (automatic || !['wrong', 'rejected'].includes(prior.status))) refuse('这份节令奖励已提交，请刷新查看状态');
        ctx.record.receipts[saved] = { status: 'sent', at: now, end: row.endTime || 0 };
        ctx.save();
        ctx.assertCurrent();
      },
    });
    ctx.assertCurrent();
    if (saved) {
      const receipts = ctx.record.receipts;
      if (result.ok) receipts[saved].status = result.correct === false ? 'wrong' : 'claimed';
      else if (result.outcome === 'unsent') delete receipts[saved];
      else if (result.outcome === 'rejected') receipts[saved].status = 'rejected';
      ctx.save();
    }
    return result;
  }

  const panel = input => run(journalOptions, async ctx => {
    const state = await getSolarCalendar(options(ctx, input));
    ctx.assertCurrent();
    return review(ctx, state).panel;
  });
  const action = (step, input, env) => run(journalOptions, async ctx => {
    if (step === 'policy') {
      if (!isInt(ctx.record.revision + 1) || input?.confirm !== true || !policyValid(input.policy) || input.revision !== ctx.revision())
        refuse('账号或节令设置已变化，请重新查询');
      ctx.update(input, { ...input.policy });
      due = active(ctx.record) ? clock() + 2000 : Infinity;
      return { ok: true, message: active(ctx.record) ? '节令托管已开启' : '节令托管已关闭' };
    }
    if (!actions.includes(step) || !isInt(input?.id, 1)) refuse('请选择当前节令');
    const opts = options(ctx, env);
    const calendar = await getSolarCalendar(opts);
    ctx.assertCurrent();
    review(ctx, calendar);
    return perform(ctx, step, input, calendar, opts, false);
  });
  async function patrol(current, link) {
    if (nextAt(link) > clock()) return null;
    due = clock() + 30000;
    if (!current()) return null;
    try {
      const result = await run(journalOptions, async ctx => {
        const opts = options(ctx);
        const state = await getSolarCalendar(opts);
        ctx.assertCurrent();
        const pick = review(ctx, state).ready[0];
        if (!pick) return { delay: scheduleDelay(state) };
        const receipt = await perform(ctx, pick.action, pick.input, state, opts, true);
        return { delay: receipt.outcome === 'unsent' ? 60000 : 15000, receipt };
      }, current);
      if (current() && connection === link) due = result ? clock() + result.delay : Infinity;
      return result?.receipt ?? null;
    } catch (error) {
      if (current() && connection === link) {
        const busy = error?.code === 'COMMERCE_BUSY';
        due = clock() + (busy ? 15000 : 300000);
        if (!busy) (deps.log || require('../utils/utils').log)('节日签到', '本轮未能核对节令状态，已保留操作记录', {
          module: 'activity', event: 'festival_check', result: 'paused', logKind: 'status',
        });
      }
      return null;
    }
  }
  return { panel, action, patrol, nextAt };
}
module.exports = { createFestivalRewards, checkedOption };
