'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'festival-rewards-'));
process.env.FARM_DATA_DIR = data;
after(() => fs.rmSync(data, { recursive: true, force: true }));
const { types, loadProto } = require('../src/utils/proto');
before(loadProto);
const calendar = require('../src/services/solar-calendar');
const { createFestivalRewards, checkedOption } = require('../src/services/festival-rewards');
const all = { claim: true, answer: true, season: true };
const none = { claim: false, answer: false, season: false };
const windowStart = 1797868800;
const windowEnd = 1798473599;
function fixture() {
  const event = { id: 406, window_status: 2, open_start_time: windowStart, open_end_time: windowEnd,
    rewards: [{ id: 26086, count: 20 }, { id: 1002, count: 200 }],
    question_rewards: [{ id: 26086, count: 10 }, { id: 1002, count: 100 }], wrong_options: [] };
  const season = { id: 4, reward_claimable: true, rewards: [{ id: 1041, count: 3 }] };
  const env = { now: (windowStart + 50) * 1000, socket: {}, account: 'first', connected: true, current: true,
    reads: 0, writes: [], logs: [], event, season };
  const deps = {
    dir: fs.mkdtempSync(path.join(data, 'worker-')), now: () => env.now,
    getConnection: () => env.socket, isReady: () => env.connected,
    ownership: () => {
      const { socket, account } = env;
      return { connection: socket, account, key: account, valid: () => env.connected && account === env.account && socket === env.socket };
    },
    log: (...args) => env.logs.push(args),
    async sendMsgAsync(service, method, body) {
      assert.equal(service, 'gamepb.solartermspb.SolarTermsV2Service');
      const request = types[method + 'Request'].decode(body);
      let reply;
      if (method === 'GetSolarTermsV2') {
        env.reads++;
        reply = { events: [event], seasons: [season], server_time: Math.floor(env.now / 1000), default_event_id: event.id };
        await env.onRead?.(reply);
      } else {
        env.writes.push({ method, id: Number(request.id), index: request.option_index });
        if (method === 'ClaimSolarSeason') reply = { updated_season: { ...season, reward_claimed: true }, rewards: season.rewards };
        if (method === 'ClaimSolarTermsV2') reply = { updated_event: { ...event, direct_claimed: true }, rewards: event.rewards };
        if (method === 'AnswerSolarTerms') reply = { updated_event: { ...event, quiz_claimed: true }, correct: true, rewards: event.question_rewards };
        await env.onWrite?.(reply);
      }
      return { body: types[method + 'Reply'].encode(reply).finish() };
    },
  };
  const restart = () => {
    env.manager = createFestivalRewards(calendar, deps);
    env.manager.nextAt(env.socket);
  };
  restart();
  return Object.assign(env, {
    restart, deps,
    file: () => path.join(deps.dir, 'game-actions', env.account + '.festival.json'),
    async policy(policy = all) {
      const { automation } = await env.manager.panel();
      return env.manager.action('policy', { revision: automation.revision, confirm: true, policy });
    },
    async tick(ms = 15000) {
      env.now += ms;
      return env.manager.patrol(() => env.current, env.socket);
    },
  });
}

test('first startup and disabled restarts do not read the game or create a journal', async () => {
  const f = fixture();
  assert.equal(await f.tick(3000), null);
  assert.equal(f.manager.nextAt(f.socket), Infinity);
  assert.equal(f.reads, 0);
  assert.equal(fs.existsSync(f.file()), false);
  const { automation } = await f.manager.panel();
  assert.deepEqual(automation.policy, none);
  for (const policy of [{ ...all, answer: 1 }, { claim: true }, { ...all, extra: false }])
    await assert.rejects(f.manager.action('policy', { ...automation, policy, confirm: true }), { code: 'FESTIVAL_CHANGED' });
  await assert.rejects(f.manager.action('policy', { ...automation, policy: all }), { code: 'FESTIVAL_CHANGED' });
  await f.policy();
  await assert.rejects(f.manager.action('policy', { ...automation, confirm: true }), { code: 'FESTIVAL_CHANGED' });
  await f.policy(none);
  f.restart();
  const reads = f.reads;
  await f.tick(60000);
  assert.equal(f.reads, reads);
  assert.equal(f.writes.length, 0);
});
test('one action per tick, ordered direct then reviewed quiz then album, no replay on lagging upstream state', async () => {
  const f = fixture();
  await f.policy();
  assert.equal(await f.tick(1999), null);
  assert.equal((await f.tick(1)).ok, true);
  assert.equal(await f.tick(14999), null);
  assert.equal((await f.tick(1)).correct, true);
  assert.equal((await f.tick()).ok, true);
  assert.equal(await f.tick(), null);
  assert.deepEqual(f.writes, [
    { method: 'ClaimSolarTermsV2', id: 406, index: undefined },
    { method: 'AnswerSolarTerms', id: 406, index: 0 },
    { method: 'ClaimSolarSeason', id: 4, index: undefined },
  ]);
  const { automation, events, seasons } = await f.manager.panel();
  assert.equal(automation.blocked.length, 3);
  assert.equal(events[0].canAnswer || events[0].canClaim || seasons[0].canClaim, false);
  f.event.direct_claimed = true;
  f.event.quiz_claimed = true;
  f.season.reward_claimed = true;
  assert.deepEqual((await f.manager.panel()).automation.blocked, []);
  f.restart();
  await f.tick();
  assert.equal(f.writes.length, 3);
});
test('rewards-only preset excludes quiz, other accounts and paused windows', async () => {
  const f = fixture();
  await f.policy({ ...all, answer: false });
  f.current = false;
  await f.tick();
  f.current = true;
  f.account = 'second';
  f.socket = {};
  f.restart();
  await f.tick();
  assert.equal(f.writes.length, 0);
  f.account = 'first';
  f.restart();
  for (let i = 0; i < 3; i++) await f.tick();
  assert.deepEqual(f.writes.map(x => x.method), ['ClaimSolarTermsV2', 'ClaimSolarSeason']);
});
test('season state, server clock and valid positive rewards gate every submission', async () => {
  const f = fixture();
  f.season.reward_claimable = false;
  f.now = (windowStart - 65) * 1000;
  await f.policy();
  await f.tick();
  assert.equal(f.manager.nextAt(f.socket), windowStart * 1000);
  f.event.window_status = 1;
  await f.tick(50000);
  f.event.window_status = 2;
  f.event.rewards[0].count = 0;
  await f.tick(1800000);
  f.event.rewards[0].count = 20;
  f.event.rewards.push({ ...f.event.rewards[0] });
  await f.tick(1800000);
  f.event.rewards.pop();
  f.now = (windowEnd - 2) * 1000;
  await f.tick(1);
  await f.tick(1800000);
  assert.deepEqual(f.writes, []);
});
test('reviewed quiz requires exact question, options, season, seed, counts and no recorded wrong option', async () => {
  const f = fixture();
  const row = (await f.manager.panel()).events[0];
  assert.equal(row.name, '冬至');
  assert.equal(row.quizVerified, true);
  assert.equal(checkedOption(row), 0);
  for (const change of [
    { id: 410 }, { question: row.question + '!' }, { options: [...row.options].reverse() },
    { startTime: row.startTime + 1 }, { endTime: row.endTime - 1 }, { wrongOptions: [0] },
    { wrongOptions: [12] }, { wrongOptions: [1, 1] }, { rewards: [{ ...row.rewards[0], id: 20441 }, row.rewards[1]] },
    { questionRewards: [{ ...row.questionRewards[0], count: '9' }, row.questionRewards[1]] },
  ]) assert.equal(checkedOption({ ...row, ...change }), -1);
  await f.policy({ ...none, answer: true });
  f.event.wrong_options = [0];
  await f.tick();
  assert.deepEqual(f.writes, []);
});
test('fresh server reads and connection-bound confirmations reject stale manual writes before transport', async () => {
  const f = fixture();
  const { automation, events } = await f.manager.panel();
  const input = { id: 406, stamp: events[0].claimStamp };
  await assert.rejects(f.manager.action('claim', { id: 406 }), { code: 'FESTIVAL_CHANGED' });
  f.event.rewards[0].count++;
  await assert.rejects(f.manager.action('claim', input), { code: 'FESTIVAL_CHANGED' });
  f.event.rewards[0].count--;
  f.socket = {};
  await assert.rejects(f.manager.action('policy', { ...automation, policy: all, confirm: true }), { code: 'FESTIVAL_CHANGED' });
  await assert.rejects(f.manager.action('claim', input), { code: 'FESTIVAL_CHANGED' });
  f.onRead = () => { f.account = 'second'; };
  await assert.rejects(f.manager.action('claim', input), { code: 'COMMERCE_OWNER' });
  assert.equal(f.writes.length, 0);
});
test('manual and automatic claims share the same reservation even across a restart and extended window', async () => {
  const f = fixture();
  await f.policy({ ...none, claim: true });
  const row = (await f.manager.panel()).events[0];
  const input = { id: 406, stamp: row.claimStamp };
  assert.equal((await f.manager.action('claim', input)).ok, true);
  await assert.rejects(f.manager.action('claim', input), { code: 'FESTIVAL_INELIGIBLE' });
  f.restart();
  f.event.open_start_time--;
  f.event.open_end_time++;
  await f.tick();
  assert.equal(f.writes.length, 1);
});
test('only a confirmed unsent failure permits automatic retry', async () => {
  const f = fixture();
  await f.policy({ ...none, claim: true });
  f.onWrite = () => { throw Object.assign(new Error('local'), { isLocalRequestRejection: true }); };
  assert.equal((await f.tick()).outcome, 'unsent');
  f.onWrite = undefined;
  await f.tick(59999);
  assert.equal(f.writes.length, 1);
  assert.equal((await f.tick(1)).ok, true);
  assert.equal(f.writes.length, 2);
});
test('timeout, ambiguous local failure, wrong reply id, missing rewards and inconsistent grants remain reserved', async () => {
  for (const change of [
    () => { throw new Error('timeout'); },
    () => { throw Object.assign(new Error('local'), { isLocalRequestRejection: true, unknown: true }); },
    r => { r.updated_event.id = 405; }, r => { r.rewards = []; },
    r => { r.rewards = [{ id: 26086, count: 19 }]; },
  ]) {
    const f = fixture();
    await f.policy({ ...none, claim: true });
    f.onWrite = change;
    assert.equal((await f.tick()).outcome, 'unknown');
    f.restart();
    await f.tick();
    assert.equal(f.writes.length, 1);
    assert.equal((await f.manager.panel()).automation.blocked[0].status, 'sent');
    f.event.direct_claimed = true;
    assert.equal((await f.manager.panel()).automation.blocked.length, 0);
  }
});
test('a disconnect after sending preserves the durable reservation, a disconnect on read sends nothing', async () => {
  for (const stage of ['onRead', 'onWrite']) {
    const f = fixture();
    await f.policy({ ...none, claim: true });
    f[stage] = () => { f.socket = {}; };
    await f.tick();
    f[stage] = undefined;
    f.restart();
    await f.tick();
    assert.equal(f.writes.length, 1);
  }
});
test('a wrong answer never triggers an automatic second guess', async () => {
  const f = fixture();
  await f.policy({ ...none, answer: true });
  f.onWrite = r => { r.correct = false; r.rewards = []; r.updated_event.quiz_wrong_today = true; r.updated_event.quiz_claimed = false; };
  assert.equal((await f.tick()).correct, false);
  f.event.wrong_options = [0];
  f.restart();
  await f.tick(86400000);
  const next = (await f.manager.panel()).events[0];
  assert.equal(next.quizVerified, false);
  assert.equal(next.canAnswer, true);
  assert.equal(f.writes.length, 1);
  await assert.rejects(f.manager.action('answer', {
    id: next.id, optionIndex: 0, stamp: next.answerStamp, expectedQuestion: next.question,
  }), { code: 'FESTIVAL_ANSWER_CHANGED' });
});
test('duplicate server events, damaged local journal and a competing commerce action stop the patrol', async () => {
  const f = fixture();
  await f.policy();
  f.onRead = state => state.events.push({ ...state.events[0] });
  await f.tick();
  f.onRead = undefined;
  await require('../src/services/manual-commerce').exclusive(() => f.tick(300000));
  assert.equal(f.manager.nextAt(f.socket), f.now + 15000);
  const saved = JSON.parse(fs.readFileSync(f.file()));
  saved.receipts.invalid = { status: 'claimed', at: 42, end: 0 };
  fs.writeFileSync(f.file(), JSON.stringify(saved));
  await f.tick(15000);
  assert.equal(f.writes.length, 0);
  assert.equal(f.logs.length, 2);
});

test('an earlier question without a reward preview stays manual, even with all automation enabled', async () => {
  const f = fixture();
  f.event.question_rewards = [];
  await f.policy({ ...none, answer: true });
  await f.tick();
  assert.equal(f.writes.length, 0);
  const row = (await f.manager.panel()).events[0];
  assert.equal(row.canAnswer, true);
  assert.equal(row.quizVerified, false);
  f.onWrite = r => { r.rewards = [{ id: 26086, count: 10 }]; };
  const manual = await f.manager.action('answer', { id: 406, stamp: row.answerStamp, optionIndex: 0, expectedQuestion: row.question });
  assert.equal(manual.correct, true);
  assert.equal(f.writes.length, 1);
});
