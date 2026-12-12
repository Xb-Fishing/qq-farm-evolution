'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { registerAdminSolarCalendarRoutes } = require('../src/controllers/admin-solar-calendar-routes');
const { registerAdminGameUpdateRoutes } = require('../src/controllers/admin-game-update-routes');
const { createActivityReadCache } = require('../src/controllers/activity-read-cache');

function fixture() {
  const routes = new Map();
  const h = { id: 'a', access: true, connected: true, scope: 'first', socket: 1, reads: 0, writes: 0, now: 0 };
  const provider = {
    getStatus: () => ({ connection: { connected: h.connected } }),
    getGamePanelReadScope: () => h.scope,
    getCalendarConnection: () => h.socket,
    isAccountRunning: () => true,
    getSolarCalendar: async () => {
      h.reads++;
      if (h.read) return h.read();
      return { stamp: h.reads };
    },
    operateSolarCalendar: async () => {
      h.writes++;
      return h.write ? h.write() : { ok: true };
    },
    getPetTravel: () => h.read(),
    runPetTravelAction: () => h.write(),
  };
  const context = {
    provider, activityReader: createActivityReadCache({ now: () => h.now }),
    app: { get: (url, fn) => routes.set(`get${url}`, fn), post: (url, fn) => routes.set(`post${url}`, fn) },
    getAccountIdFromRequest: () => h.id, canAccessAccount: () => h.access,
    sendProviderError: (res, err) => res.status(502).json({ ok: false, error: err.message }),
  };
  registerAdminSolarCalendarRoutes(context);
  registerAdminGameUpdateRoutes(context);
  h.request = async (verb = 'get', path = 'festival') => {
    const res = { statusCode: 200, status(n) { this.statusCode = n; return this; }, json(data) { this.body = data; } };
    await routes.get(`${verb}/api/activity/${path}`)({ body: { action: 'claim' } }, res);
    return { status: res.statusCode, ...res.body };
  };
  h.provider = provider;
  return h;
}

test('calendar coalesces a read only for the same binding and physical connection', async () => {
  const h = fixture();
  const [a, b] = await Promise.all([h.request(), h.request()]);
  assert.equal(a.calendar.stamp, 1);
  assert.equal(b.calendar.stamp, 1);
  assert.equal(h.reads, 1);
  assert.equal((await h.request()).upstreamCached, true);
  h.scope = 'reassigned';
  assert.equal((await h.request()).calendar.stamp, 2);
  h.socket++;
  assert.equal((await h.request()).calendar.stamp, 3);
  h.id = 'b';
  assert.equal((await h.request()).calendar.stamp, 4);
  h.now += 60001;
  assert.equal((await h.request()).calendar.stamp, 5);
});

test('calendar coalesces failures but a new socket cannot inherit a previous error', async () => {
  const h = fixture();
  h.read = () => { throw new Error('old state'); };
  assert.equal((await h.request()).status, 502);
  h.read = null;
  assert.equal((await h.request()).status, 502);
  assert.equal(h.reads, 1);
  h.socket++;
  assert.equal((await h.request()).calendar?.stamp, 2);
});

test('calendar permission and binding changes during readiness prevent reads and writes', async () => {
  for (const verb of ['get', 'post']) {
    for (const [field, value, status] of [['id', 'other', 403], ['access', false, 403], ['connected', false, 409], ['scope', null, 409]]) {
      const h = fixture();
      h.provider.isAccountRunning = async () => { h[field] = value; return true; };
      const result = await h.request(verb);
      assert.equal(result.status, status);
      assert.equal(h.reads + h.writes, 0);
    }
  }
});

for (const [verb, path] of [['get', 'festival'], ['post', 'festival'], ['get', 'pet-travel'], ['post', 'pet-travel/action']]) {
  test(`${verb} ${path} discards stale data and errors after replacing the account or session`, async () => {
    const cases = [['id', 'new', 403], ['access', false, 403], ['scope', 'replacement', 409], ['connected', false, 409]];
    if (path === 'festival') cases.push(['socket', 2, 409]);
    for (const [field, value, status] of cases) {
      for (const fail of [true, false]) {
        const h = fixture();
        h.read = h.write = async () => {
          h[field] = value;
          if (fail) throw Object.assign(new Error('stale response'), { business: true, code: 'FESTIVAL_INELIGIBLE' });
          return { ok: true, marker: 'stale response' };
        };
        const result = await h.request(verb, path);
        assert.equal(result.status, status);
        assert.equal(result.ok, false);
        assert.equal(JSON.stringify(result).includes('stale response'), false);
      }
    }
  });
}

test('calendar success, business refusal and unknown outcome invalidate reads even when a result arrives late', async () => {
  for (const failure of [false, true, 'unknown']) {
    const h = fixture();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    h.read = () => gate;
    const pending = h.request();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.reads, 1);
    h.write = () => {
      if (failure) throw Object.assign(new Error('refused'), { business: failure === true });
      return { ok: true };
    };
    const write = await h.request('post');
    assert.equal(write.status, failure ? (failure === true ? 400 : 502) : 200);
    h.read = null;
    const fresh = await h.request();
    release({ stamp: -1 });
    const late = await pending;
    assert.equal(fresh.calendar?.stamp, 2);
    assert.equal(late.status, 409);
    assert.equal((await h.request()).calendar?.stamp, 2);
    assert.equal(h.writes, 1);
    assert.equal(h.reads, 2);
  }
});

test('the final calendar socket check can reject a cached reply without a second upstream query', async () => {
  const h = fixture();
  await h.request();
  let count = 0;
  h.provider.getCalendarConnection = () => ++count === 1 ? 1 : 2;
  const cached = await h.request();
  assert.equal(cached.status, 409);
  assert.equal(h.reads, 1);
  h.provider.getCalendarConnection = () => null;
  assert.equal((await h.request('post')).status, 409);
  assert.equal(h.writes, 0);
});

test('an interrupted calendar read cannot restore state when permission returns', async () => {
  const h = fixture();
  h.read = () => { h.access = false; return { stamp: -1 }; };
  assert.equal((await h.request()).status, 403);
  h.read = null;
  h.access = true;
  assert.equal((await h.request()).calendar?.stamp, 2);
});

test('a delayed connection lookup cannot evict or bypass a newer calendar write', async () => {
  const h = fixture();
  let releaseLookup;
  let releaseWrite;
  const lookup = new Promise(resolve => { releaseLookup = resolve; });
  const writing = new Promise(resolve => { releaseWrite = resolve; });
  h.provider.getCalendarConnection = () => lookup;
  const stale = h.request('post');
  await new Promise(resolve => setImmediate(resolve));
  h.provider.getCalendarConnection = () => 2;
  h.write = () => writing;
  const first = h.request('post');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.writes, 1);
  releaseLookup(1);
  await new Promise(resolve => setImmediate(resolve));
  releaseWrite({ ok: true });
  assert.equal((await stale).status, 409);
  assert.equal((await first).ok, true);
  assert.equal(h.writes, 1);
  assert.equal((await h.request()).calendar?.stamp, 1);
});
