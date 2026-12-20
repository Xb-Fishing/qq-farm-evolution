'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./activity-availability.test');
const { START, STOP } = require('./fixtures/retired-invite-gifts');

const invite = '/api/activity/invite-gifts';
const qingmei = '/api/activity/qingmei';
const travel = '/api/activity/pet-travel';
const festival = '/api/activity/festival';
const mail = '/api/activity/emails';
const evidence = '/api/activity/game-update-evidence';
const catalog = '/api/activity/game-update-catalog';

function activityApi() {
  const api = h.apiMock();
  api.setGet(async (url, config) => {
    const account = config.headers['x-account-id'];
    switch (url) {
      case invite:
        return { data: { ok: true, data: { available: true, balance: '5', items: [], physical: true } } };
      case qingmei:
        return { data: { ok: true, data: {
          active: true, activityId: '2026121702', dailyActivityId: '2026121701',
          name: `琼酿换万金 · ${account}`, stamp: 'fixture', next: '待巡查',
          policy: { revision: 2, claim: false, plant: false, brew: true, share: false, rounds: 2 },
          dailySeed: { closed: false, known: true, claimed: false },
          actions: { claimSeed: { enabled: true } },
        } } };
      case festival:
        return { data: { ok: true, calendar: { events: [], seasons: [] } } };
      case evidence:
        return { data: { ok: true, evidence: { collectedAt: STOP, sources: { emails: { status: 'ok' } } } } };
      case mail:
        return { data: { ok: true, snapshot: {
          boxes: { 1: { ok: true, total: 3, claimable: 2 }, 2: { ok: true, total: 1, claimable: 0 } },
        } } };
      case catalog:
        return { data: { ok: true, catalog: { source: { alias: 'fixture' }, series: [], scores: [], milestones: [] } } };
      default:
        return { data: { ok: true, data: {} } };
    }
  });
  return api;
}

test('the real activity page keeps its existing panels through refresh, account switch and remount at the old activity time', async t => {
  let now = STOP;
  t.mock.method(Date, 'now', () => now);
  const api = activityApi();
  let page = h.mountActivityPage(api);
  t.after(() => h.render(null, page.root));

  const accounts = url => api.calls.get.filter(row => row.url === url).map(row => row.accountId);
  function click(label) {
    const button = h.buttonsOf(page.root).find(row => h.textOf(row).trim() === label);
    assert.ok(button, label);
    h.click(button);
  }
  function assertRetired() {
    assert.deepEqual({
      links: h.findAll(page.root, node => node.props?.href === '#invite-gifts').length,
      panels: h.findAll(page.root, node => node.props?.id === 'invite-gifts').length,
      accounts: accounts(invite),
    }, { links: 0, panels: 0, accounts: [] });
    assert.doesNotMatch(h.textOf(page.root), /邀友兑好礼/);
  }
  async function openMail() {
    click('查看更新与邮箱');
    await h.flush();
    const text = h.textOf(page.root);
    assert.match(text, /两类邮箱：读取成功/);
    assert.match(text, /系统邮箱共 3 封 · 可领 2 封/);
    assert.match(text, /玩家邮箱共 1 封 · 可领 0 封/);
  }

  await h.flush();
  assertRetired();
  assert.match(h.textOf(page.root), /琼酿换万金 · acc-1/);
  for (const anchor of ['#pet-travel', '#qingmei', '#festival-sign-in']) {
    assert.equal(h.findAll(page.root, node => node.props?.href === anchor).length, 1);
  }
  await openMail();
  click('查询节日签到');
  click('刷新邮箱');
  click('刷新');
  await h.flush();
  assertRetired();
  assert.deepEqual(accounts(qingmei), ['acc-1', 'acc-1']);
  assert.deepEqual(accounts(travel), ['acc-1', 'acc-1']);
  assert.deepEqual(accounts(festival), ['acc-1']);
  assert.match(h.textOf(page.root), /当前没有开放的节令签到/);
  assert.deepEqual(accounts(mail), ['acc-1', 'acc-1']);

  page.accountRef.value = 'second';
  await h.flush();
  assertRetired();
  assert.match(h.textOf(page.root), /琼酿换万金 · second/);
  await openMail();
  click('查询节日签到');
  await h.flush();
  assert.equal(accounts(travel).at(-1), 'second');
  assert.equal(accounts(festival).at(-1), 'second');
  assert.equal(accounts(mail).at(-1), 'second');

  h.render(null, page.root);
  now = START;
  page = h.mountActivityPage(api);
  await h.flush();
  assert.match(h.textOf(page.root), /琼酿换万金 · acc-1/);
  click('刷新');
  await h.flush();
  await openMail();
  assert.equal(accounts(mail).at(-1), 'acc-1');
  assert.deepEqual(api.calls.post, []);
  assertRetired();
});
