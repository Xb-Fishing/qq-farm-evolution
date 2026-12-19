const { test } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./activity-availability.test');
const path = '/api/activity/invite-gifts';
const start = 1797573600000;
const end = 1797782400000;

function quoted(balance, items = []) {
  return { data: { ok: true, data: { available: true, balance, items, physical: true, observedAt: start } } };
}

test('the invite panel never carries the previous account through a late response', async t => {
  t.mock.method(Date, 'now', () => start);
  const api = h.apiMock();
  const requests = [];
  api.setGet((url, config) => {
    if (url !== path) return Promise.resolve({ data: { ok: true, data: {}, calendar: { events: [] } } });
    const pending = h.deferred();
    requests.push({ ...pending, signal: config.signal });
    return pending.promise;
  });
  const page = h.mountActivityPage(api);
  const text = () => h.textOf(page.root);
  try {
    await h.flush();
    page.accountRef.value = 'second';
    await h.flush();
    assert.equal(requests[0].signal.aborted, true);
    requests[0].resolve(quoted('7'));
    requests[1].resolve(quoted('0', [
      { id: 1, hours: 8, name: '罐头', count: 4, tickets: 1, totalHours: 32 },
      { id: 2, hours: 1, name: '化肥', count: 32, tickets: 1, totalHours: 32 },
    ]));
    await h.flush();
    assert.match(text(), /背包未见活动兑换券/);
    assert.match(text(), /1 张券对应 32 小时/);
    assert.doesNotMatch(text(), /背包有 7 张/);
    const refresh = () => h.click(h.buttonsOf(page.root).find(b => h.textOf(b).trim() === '刷新报价'));
    refresh();
    await h.flush();
    requests[2].resolve(quoted(null));
    await h.flush();
    assert.match(text(), /未读到背包券数/);
    assert.doesNotMatch(text(), /背包未见活动兑换券|1 张券对应 32 小时/);
    refresh();
    await h.flush();
    requests[3].resolve({ data: { ok: true, data: { available: false } } });
    await h.flush();
    assert.doesNotMatch(text(), /邀友兑好礼/);
    assert.deepEqual(api.calls.get.filter(r => r.url === path).map(r => r.accountId), ['acc-1', 'second', 'second', 'second']);
    assert.deepEqual(api.calls.post, []);
  } finally { h.render(null, page.root); }
});

test('at expiry the other December activity remains accessible and the invite panel makes no request', async t => {
  t.mock.method(Date, 'now', () => end);
  const api = h.apiMock();
  const page = h.mountActivityPage(api);
  try {
    await h.flush();
    assert.doesNotMatch(h.textOf(page.root), /邀友兑好礼/);
    assert.match(h.textOf(page.root), /琼酿换万金/);
    assert.equal(api.calls.get.filter(row => row.url === path).length, 0);
    assert.deepEqual(api.calls.post, []);
  } finally { h.render(null, page.root); }
});
