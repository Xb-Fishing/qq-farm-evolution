'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { WxLoginService } = require('../src/services/wx-login/service');

const waiting = "window.wx_errcode=408;window.wx_code='';";
const scanned = 'window.wx_errcode = "404"; window.wx_code = "";';
const confirmed = "window.wx_errcode = 405; window.wx_code = 'fixture-grant';";
const session = () => ({ uuid: 'fixture', guid: 'c'.repeat(32), cookies: new Map([['old', 'kept']]) });
const reply = v => new Response(v, { headers: { 'set-cookie': 'poll=fake; Path=/' } });

test('扫码轮询兼容带引号的状态、换行及完整的同名字段，取消与过期不会领取凭据', async t => {
  const svc = new WxLoginService();
  let text;
  t.mock.method(globalThis, 'fetch', async () => reply(text));
  for (const [body, state] of [
    [waiting, 'waiting'], [scanned, 'scanned'], [confirmed, 'authorized'],
    ["window.wx_errcode=\n408;window.wx_code='';", 'waiting'],
    ['window.wx_errcode=405;window.wx_code=\n"fixture-grant";', 'authorized'],
    ['wx_errcode=405\r\nwindow.wx_code="fixture-grant"', 'authorized'],
    ["\uFEFF wx_errcode = '408'\n", 'waiting'],
    ['window.wx_code="fixture-grant";\nwindow.wx_errcode="405";', 'authorized'],
    ['{"wx_errcode":"404","wx_code":""}', 'scanned'],
    ['{"wx_code":"fixture-grant", "wx_errcode":405}', 'authorized'],
    ['window.wx_errcode="403";', 'cancelled'], ["wx_errcode='402'", 'expired'],
  ]) {
    text = body;
    const target = session();
    assert.equal(await svc.poll(target), state);
    assert.equal(target.oauthCode, state === 'authorized' ? 'fixture-grant' : undefined);
    assert.equal(target.cookies.has('poll'), !['cancelled', 'expired'].includes(state));
    assert.equal(target.cookies.get('old'), 'kept');
  }
});

test('轮询异常不采纳正文、Cookie、注释或冲突状态，不泄漏原文', async t => {
  const svc = new WxLoginService();
  let text;
  t.mock.method(globalThis, 'fetch', async () => reply(text));
  for (const input of [
    '', '   ', `<html>${  confirmed  }</html>`, `/*${  confirmed  }*/`,
    `x${  confirmed}`, 'not_wx_errcode=405;window.wx_code="fixture-grant";',
    'window.wx_errcode=405.0;window.wx_code="fixture-grant";',
    'window.wx_errcode=405oops;window.wx_code="fixture-grant";',
    `${confirmed  }window.wx_errcode=403;`, `wx_errcode=403;${  confirmed}`,
    `${confirmed  }window.wx_code='other';`, `${confirmed  }garbage`,
    'wx_errcode=405;', 'wx_errcode=405;wx_code=" ";',
    'wx_errcode=405;wx_code="line\nbreak";', 'wx_errcode=405;wx_code="fake\\n";',
    'wx_code="fixture-grant";', 'wx_errcode=404;wx_code="fixture-grant";',
    '{"wx_errcode":403, "wx_errcode":405, "wx_code":"fixture-grant"}',
    '{"other":{"wx_errcode":405,"wx_code":"fixture-grant"}}',
    'window.wx_errcode=999;', 'x'.repeat(10000) + confirmed,
  ]) {
    text = input;
    const target = session();
    await assert.rejects(svc.poll(target), e => {
      assert.equal(e.wxStage, 'qr_poll');
      assert.match(e.wxFailure, /^poll_[a-z_]+$/);
      assert.doesNotMatch(e.message + JSON.stringify(e), /fixture-grant|wx_errcode|wx_code|Unrecognized|<html>|garbage/);
      return true;
    });
    assert.equal(target.oauthCode, undefined);
    assert.deepEqual([...target.cookies], [['old', 'kept']]);
  }
});

test('轮询发出后原会话释放，迟到的确认不会重建已销毁的状态', async t => {
  const svc = new WxLoginService(); const target = session();
  let fulfill;
  t.mock.method(globalThis, 'fetch', () => new Promise(resolve => { fulfill = resolve; }));
  const pending = svc.poll(target);
  svc.destroy(target);
  fulfill(reply(confirmed));
  await assert.rejects(pending);
  assert.equal(target.oauthCode, undefined);
  assert.equal(target.cookies.size, 0);
});

function load(name, deps, globals = {}) {
  const file = path.join(__dirname, '../src', `${name  }.js`);
  const mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    exports: mod.exports, module: mod, Error, Buffer, URL, clearTimeout, setTimeout, process: { env: {} },
    require(id) {
      if (id === 'node:crypto') return require(id);
      assert.ok(Object.hasOwn(deps, id), id);
      return deps[id];
    },
    ...globals,
  }, { filename: file });
  return mod.exports;
}

async function setup(t, inputs, clock = Date) {
  const active = session(); const observed = { requests: 0, confirms: 0, pauses: [], messages: [], pause: null };
  const { cookies } = active;
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(new URL(url).pathname, '/connect/l/qrconnect');
    const i = observed.requests++;
    assert.ok(i < inputs.length, 'unexpected poll');
    assert.ok(!cookies.has('poll'));
    if (typeof inputs[i] === 'function') return inputs[i]();
    return inputs[i] instanceof Response ? inputs[i] : reply(inputs[i]);
  });
  class Fake extends WxLoginService {
    async createQrSession() { return { session: active, qr: Buffer.from('image') }; }
    async confirm(s) {
      assert.equal(s.oauthCode, 'fixture-grant');
      observed.confirms++;
      return { openid: 'fixture-only' };
    }
    async fetchUserInfo() { return {}; }
  }
  const adapter = load('services/wx-login-adapter', {
    './wx-login/service': { WxLoginService: Fake }, '../models/store': {},
    './logger': { createModuleLogger: () => ({ warn: (...args) => observed.messages.push(args) }) },
  }, {
    Date: clock,
    setTimeout(fn, ms) {
      if (ms > 5000) return setTimeout(fn, ms);
      observed.pauses.push(ms);
      queueMicrotask(() => { observed.pause?.(); fn(); });
    },
  });
  const id = (await adapter.getQRCode('owner')).Data.Uuid;
  const check = () => adapter.checkQR(id, 'owner');
  t.after(() => adapter.cancelWxSession(id, 'owner'));
  return { adapter, id, check, observed, active };
}

test('短暂的空白与未返回完整状态在原二维码上补查，并发轮询只确认一次', async t => {
  const { adapter, id, check, observed } = await setup(t, [' ', 'window.wx_errcode=', confirmed]);
  const result = await Promise.all([check(), check()]);
  for (const r of result) assert.equal(r.Data.acctSectResp.userName, 'fixture-only');
  assert.equal(observed.requests, 3);
  assert.equal(observed.confirms, 1);
  assert.equal(observed.pauses.length, 2);
  assert.ok(observed.pauses.every(ms => ms >= 1000));
  assert.equal((await adapter.checkQR(id, 'another')).Success, false);
  assert.equal((await check()).Success, true);
  assert.equal(observed.confirms, 1);
});

test('持续未识别时有限补查，给出可操作的中文提示，旧二维码不能再用', async t => {
  const { check, observed, adapter, id } = await setup(t, Array.from({length: 3}).fill('window.wx_errcode=999;'));
  const failed = await check();
  assert.equal(failed.Success, false);
  assert.equal(failed.definitive, true);
  assert.equal(failed.wxStage, 'qr_poll');
  assert.equal(failed.wxFailure, 'poll_unknown_status');
  assert.match(failed.Message, /刷新二维码/);
  assert.equal(adapter.getWxSessionInfo(id, 'owner'), null);
  assert.equal((await check()).Success, false);
  assert.equal(observed.requests, 3);
  assert.equal(observed.confirms, 0);
});

test('补查等待中取消原二维码，后续不会再发轮询', async t => {
  const { adapter, id, check, observed } = await setup(t, ['']);
  observed.pause = () => adapter.cancelWxSession(id, 'owner');
  assert.equal((await check()).Success, false);
  assert.equal(observed.pauses.length, 1);
  assert.equal(observed.requests, 1);
  assert.equal(observed.confirms, 0);
});

for (const [what, value] of [
  ['手机取消', 'wx_errcode=403;'], ['过期', 'wx_errcode=402;'],
  ['明确 HTTP 拒绝', new Response(null, { status: 403 })], ['页面替换', '<html>fixture-private</html>'],
  ['状态冲突', `${confirmed  }wx_errcode=403;`], ['不完整的确认', 'wx_errcode=405;'],
]) {
  test(`扫码状态收到${  what  }后停止，不补发查询、不交换凭据`, async t => {
    const { check, observed, adapter, id } = await setup(t, [value]);
    const failed = await check();
    assert.equal(failed.Success, false);
    assert.equal(observed.requests, 1);
    assert.equal(observed.pauses.length, 0);
    assert.equal(observed.confirms, 0);
    assert.equal(adapter.getWxSessionInfo(id, 'owner'), null);
    assert.doesNotMatch(JSON.stringify([failed, observed.messages]), /fixture-grant|fixture-private/);
  });
}

test('临时状态之后等到本人扫码，只更新当前会话状态，不提前交换', async t => {
  const { check, observed, active } = await setup(t, ['wx_errcode=999;', scanned]);
  const result = await check();
  assert.equal(result.Success, true);
  assert.equal(result.Data.status, 1);
  assert.equal(observed.requests, 2);
  assert.equal(observed.confirms, 0);
  assert.equal(active.oauthCode, undefined);
});

test('异常后的明确拒绝停止补查', async t => {
  const { check, observed, adapter, id } = await setup(t, ['', new Response(null, { status: 403 })]);
  const result = await check();
  assert.equal(result.Success, false);
  assert.equal(result.httpStatus, 403);
  assert.equal(result.wxStage, 'qr_poll');
  assert.equal(observed.requests, 2);
  assert.equal(observed.confirms, 0);
  assert.equal(adapter.getWxSessionInfo(id, 'owner'), null);
});

test('等候补查时原注册失效，禁止继续请求', async t => {
  const { check, observed, active } = await setup(t, ['']);
  let connected = true;
  active.registration = { guid: active.guid, active: () => connected, release() {} };
  observed.pause = () => { connected = false; };
  const result = await check();
  assert.equal(result.Success, false);
  assert.equal(observed.requests, 1);
  assert.equal(observed.confirms, 0);
});

test('轮询失败的面板回执可识别，诊断只包含固定分类与有效状态值', async t => {
  const { adapter, id } = await setup(t, ['wx_errcode=999;', 'wx_errcode=999;', 'wx_errcode=999;']);
  const log = [];
  let post;
  load('controllers/admin-proxy-routes', {
    'node-fetch': () => assert.fail('unexpected network'),
    '../services/wx-login-adapter': adapter,
    '../models/store': { getGlobalWxConfig: () => ({}) },
  }).registerAdminProxyRoutes({
    app: { post: (_, fn) => { post = fn; } },
    logger: { warn: (_, data) => log.push(data), error() {} },
  });
  const res = { json(x) { this.body = x; }, status() { return this; } };
  await post({ body: { action: 'checkqr', uuid: id }, headers: {}, currentUser: { username: 'owner' } }, res);
  assert.equal(res.body.Success, false);
  assert.equal(res.body.ok, false);
  assert.equal(log.length, 1);
  assert.deepEqual({ ...log[0] }, { event: 'wx_login_stage_failure', phase: 'checkqr',
    stage: 'qr_poll', reason: 'poll_unknown_status', pollStatus: 999 });
});

test('慢轮询首次返回空白仍可查一次，原会话超时后不能继续', async t => {
  let now = 100000;
  const { observed, check } = await setup(t, [() => { now += 32000; return reply(''); }, waiting], { now: () => now });
  const result = await check();
  assert.equal(result.Data.status, 0);
  assert.equal(observed.requests, 2);
  assert.equal(observed.confirms, 0);
});

test('补查等待结束时原会话过期，不发后续请求', async t => {
  let now = 100000;
  const { observed, check } = await setup(t, [''], { now: () => now });
  observed.pause = () => { now += 300001; };
  assert.equal((await check()).Success, false);
  assert.equal(observed.requests, 1);
  assert.equal(observed.confirms, 0);
});
