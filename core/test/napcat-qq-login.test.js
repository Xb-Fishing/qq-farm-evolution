'use strict';
const fixtureOrigin = (host = 'login.example', protocol = 'https:') => `${protocol}//${host}`;
function packetUrl(value = 'mock') {
  const target = new URL('/send_packet', fixtureOrigin());
  target.searchParams.set('access_token', value);
  target.searchParams.set('cmd', 'LightAppSvc.mini_program_auth.GetCode');
  target.searchParams.set('data', '0803');
  return target.href;
}
const mockSession = 'cred-1';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const {
  DEFAULT_NAPCAT_LOGIN_CONFIG,
  decodeNapcatCodeResponse,
  sanitizeNapcatConfigInput,
  sanitizeAccountHttpApiConfig,
  isAccountHttpApiConfigured,
  createNapcatClient,
  createNapcatQqLoginManager,
} = require('../src/services/napcat-qq-login');

const SAMPLE_CODE = 'x'.repeat(32);
const SAMPLE_DATA = Buffer.concat([Buffer.from('080310001a0022221220', 'hex'), Buffer.from(SAMPLE_CODE)]).toString('hex');
const PNG_PREFIX = 'data:image/png;base64,';

test('Protobuf 取码响应从嵌套 field 2 解码出 32 位 Code', () => {
  const wrapped = JSON.stringify({
    status: 'ok', retcode: 0, data: SAMPLE_DATA, message: '', echo: '1qdd5y0epkv', stream: 'normal-action',
  });
  assert.equal(decodeNapcatCodeResponse(Buffer.from(wrapped)), SAMPLE_CODE);
  assert.equal(decodeNapcatCodeResponse(Buffer.from(SAMPLE_DATA, 'hex')), SAMPLE_CODE);
  assert.equal(decodeNapcatCodeResponse(Buffer.from(SAMPLE_DATA)), SAMPLE_CODE);
  assert.equal(decodeNapcatCodeResponse(Buffer.from(JSON.stringify({ field2: 'direct-code' }))), 'direct-code');
  assert.equal(decodeNapcatCodeResponse(Buffer.from(JSON.stringify({ status: 'ok', data: 'not-protobuf' }))), '');
});

test('配置校验拒绝非法地址并保留留空 Token', () => {
  const current = {
    ...DEFAULT_NAPCAT_LOGIN_CONFIG,
    enabled: true,
    napcatBase: fixtureOrigin('service2.example:2367', 'https:'),
    napcatToken: 'secret-a',
    packetBase: fixtureOrigin('service2.example:2369', 'https:'),
    packetToken: 'secret-b',
  };
  assert.throws(() => sanitizeNapcatConfigInput({ napcatBase: fixtureOrigin('other.example', 'https:') }, current));
  assert.throws(() => sanitizeNapcatConfigInput({ packetCmd: 'unexpected' }, current));
  const saved = sanitizeNapcatConfigInput({
    napcatBase: `${fixtureOrigin('service2.example:2367', 'https:')}/`, napcatToken: '', packetBase: fixtureOrigin('packet.example:2369', 'https:'), packetToken: 'new-token',
  }, current);
  assert.equal(saved.napcatBase, fixtureOrigin('service2.example:2367', 'https:'));
  assert.equal(saved.napcatToken, 'secret-a');
  assert.equal(saved.packetBase, fixtureOrigin('packet.example:2369', 'https:'));
  assert.equal(saved.packetToken, 'new-token');
  assert.equal(saved.enabled, true);
  assert.throws(() => sanitizeNapcatConfigInput({ napcatBase: 'ftp://x', packetBase: fixtureOrigin('x', 'http:') }, current));
  assert.throws(() => sanitizeNapcatConfigInput({ napcatBase: fixtureOrigin('user:pass@x', 'http:'), packetBase: fixtureOrigin('x', 'http:') }, current));
  const blank = sanitizeNapcatConfigInput({
    enabled: false,
    napcatBase: '',
    napcatToken: '',
    packetBase: '',
    packetToken: '',
  }, DEFAULT_NAPCAT_LOGIN_CONFIG);
  assert.equal(blank.enabled, false);
  assert.equal(blank.napcatBase, '');
  assert.equal(blank.napcatToken, '');
  assert.equal(blank.packetBase, '');
  assert.equal(blank.packetToken, '');
  assert.equal(blank.httpApiEnabled, undefined);
  assert.equal(blank.httpApiUrl, undefined);

  assert.deepEqual(sanitizeAccountHttpApiConfig({ httpApiEnabled: false, httpApiUrl: '' }, {}), {
    httpApiEnabled: false, httpApiUrl: '',
  });
  const accountConfig = sanitizeAccountHttpApiConfig({
    httpApiEnabled: true,
    httpApiUrl: packetUrl(),
  }, {});
  assert.equal(accountConfig.httpApiEnabled, true);
  assert.equal(accountConfig.httpApiUrl, packetUrl());
  assert.equal(isAccountHttpApiConfigured({ platform: 'qq', ...accountConfig }), true);
  assert.equal(isAccountHttpApiConfigured({ platform: 'wx', ...accountConfig }), false);
  assert.equal(isAccountHttpApiConfigured({ platform: 'qq', httpApiEnabled: false, httpApiUrl: accountConfig.httpApiUrl }), false);
  assert.throws(() => sanitizeAccountHttpApiConfig({ httpApiEnabled: true, httpApiUrl: '' }, {}));
  assert.throws(() => sanitizeAccountHttpApiConfig({ httpApiEnabled: true, httpApiUrl: 'file:///tmp/send_packet' }, {}));
  assert.throws(() => sanitizeAccountHttpApiConfig({ httpApiEnabled: 'true', httpApiUrl: accountConfig.httpApiUrl }, {}));
  assert.deepEqual(sanitizeAccountHttpApiConfig({ httpApiEnabled: false, httpApiUrl: '' }, accountConfig), {
    httpApiEnabled: false, httpApiUrl: '',
  });
  assert.deepEqual(sanitizeAccountHttpApiConfig({ httpApiEnabled: false }, accountConfig), {
    httpApiEnabled: false, httpApiUrl: accountConfig.httpApiUrl,
  });
});

test('单账号 HTTPAPI 请求完整地址并解码 Protobuf，未启用时拒绝', async () => {
  const target = packetUrl();
  const calls = [];
  const client = createNapcatClient({
    request: async config => {
      calls.push(config);
      return { status: 200, data: Buffer.from(JSON.stringify({ status: 'ok', retcode: 0, data: SAMPLE_DATA })) };
    },
  });
  assert.equal(await client.getHttpApiCode({ httpApiEnabled: true, httpApiUrl: target }), SAMPLE_CODE);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].url, new URL(target).href);
  assert.equal(calls[0].responseType, 'arraybuffer');
  assert.equal(calls[0].maxRedirects, 0);
  await assert.rejects(
    () => client.getHttpApiCode({ httpApiEnabled: false, httpApiUrl: target }),
    error => error.code === 'HTTP_API_DISABLED',
  );
});

test('NapCat 客户端静默登录、刷新二维码、轮询状态并调用取码服务', async () => {
  const calls = [];
  const qrCalls = [];
  let preflight = true;
  const fixtureToken = 'fixture-napcat-token';
  const client = createNapcatClient({
    qrcode: { toDataURL: async (url, opts) => { qrCalls.push({ url, opts }); return `${PNG_PREFIX}AAAA`; } },
    request: async config => {
      calls.push(config);
      if (config.url.endsWith('/api/auth/login')) {
        const body = typeof config.data === 'string' ? JSON.parse(config.data) : config.data;
        assert.equal(body.hash, createHash('sha256').update(`${fixtureToken}.napcat`).digest('hex'));
        return { status: 200, data: { code: 0, data: { Credential: mockSession } } };
      }
      if (config.url.includes('/send_packet?')) {
        assert.equal(config.responseType, 'arraybuffer');
        const url = new URL(config.url);
        assert.equal(url.searchParams.get('access_token'), fixtureToken);
        assert.equal(url.searchParams.get('cmd'), 'LightAppSvc.mini_program_auth.GetCode');
        assert.equal(url.searchParams.get('data'), DEFAULT_NAPCAT_LOGIN_CONFIG.packetData);
        const json = JSON.stringify({ status: 'ok', retcode: 0, data: SAMPLE_DATA });
        return { status: 200, data: Buffer.from(json) };
      }
      assert.equal(config.headers.Authorization, 'Bearer cred-1');
      if (config.url.endsWith('/api/QQLogin/RefreshQRcode')) {
        return { status: 200, data: { code: 0, data: { qrcodeurl: `${fixtureOrigin('txz.qq.com', 'https:')}/p?k=fixture` } } };
      }
      if (config.url.endsWith('/api/QQLogin/CheckLoginStatus')) {
        if (preflight) {
          preflight = false;
          return { status: 200, data: { code: 0, data: { isLogin: false } } };
        }
        return { status: 200, data: { code: 0, data: { isLogin: true, coreReady: true, loginPhase: 'confirmed' } } };
      }
      if (config.url.endsWith('/api/Process/Restart')) {
        assert.equal(config.headers.Authorization, 'Bearer cred-1');
        return { status: 200, data: { code: 0, message: 'restarting' } };
      }
      throw new Error(`unexpected url ${config.url}`);
    },
  });

  let clock = 1000000;
  const store = {
    getNapcatLoginConfig: () => ({
      ...DEFAULT_NAPCAT_LOGIN_CONFIG,
      enabled: true,
      napcatBase: fixtureOrigin('localhost:2367', 'http:'),
      napcatToken: fixtureToken,
      packetBase: fixtureOrigin('localhost:2369', 'http:'),
      packetToken: fixtureToken,
    }),
  };
  const manager = createNapcatQqLoginManager({ store, client, now: () => clock });
  try {
    const created = await manager.create('owner-a');
    assert.equal(created.status, 'waiting_scan');
    assert.match(created.qrImage, /^data:image\/png;base64,/);
    assert.equal(qrCalls.length, 1);
    assert.equal(qrCalls[0].url, `${fixtureOrigin('txz.qq.com', 'https:')}/p?k=fixture`);
    assert.doesNotMatch(JSON.stringify(created), /cred-1|fixture/);

    clock += 600;
    const status = await manager.status('owner-a', created.taskId);
    assert.equal(status.status, 'confirmed');
    assert.match(status.qrImage, /^data:image\/png;base64,/);
    await assert.rejects(() => manager.code('owner-b', created.taskId), error => error.code === 'NOT_FOUND');
    const code = await manager.code('owner-a', created.taskId);
    assert.deepEqual(code, { code: SAMPLE_CODE, nickname: '', napcatRestart: true });
    assert.ok(calls.some(call => call.url.endsWith('/api/Process/Restart')));
    await assert.rejects(() => manager.code('owner-a', created.taskId), error => error.code === 'NOT_FOUND');
  } finally {
    await manager.cancel('owner-a', 'missing').catch(() => {});
  }
});

test('失败响应、错误字段和非取码地址不能变成登录码', () => {
  for (const body of [{ status: 'failed', data: SAMPLE_DATA }, { retcode: 1, field2: SAMPLE_CODE },
    { error: SAMPLE_DATA }, { message: SAMPLE_DATA }, { data: '1000' }])
    assert.equal(decodeNapcatCodeResponse(Buffer.from(JSON.stringify(body))), '');
  for (const url of [packetUrl().replace('send_packet', 'other'), `${packetUrl()}&cmd=x`,
    packetUrl().replace('0803', 'bad'), packetUrl().replace('https:', 'http:')])
    assert.throws(() => sanitizeAccountHttpApiConfig({ httpApiEnabled: true, httpApiUrl: url }));
});

test('独占 NapCat 进程，已登录时不扫码，取消、配置变化和会话失效后不重启', async () => {
  for (const cause of ['occupied', 'cancel', 'config', 'session', 'expiry']) {
    let at = 0;
    let finish;
    let authorized = true;
    let restarts = 0;
    const config = { enabled: true, napcatBase: fixtureOrigin(), napcatToken: 'mock', packetBase: fixtureOrigin(), packetToken: 'mock' };
    const manager = createNapcatQqLoginManager({
      now: () => at, store: { getNapcatLoginConfig: () => config },
      client: {
        login: async () => 'mock',
        checkStatus: async () => cause === 'occupied' || at ? 'confirmed' : 'waiting_scan',
        refreshQr: async () => ({ qrImage: 'mock' }),
        getCode: () => new Promise(resolve => { finish = resolve; }),
        restart: async () => { restarts++; return true; },
      },
    });
    if (cause === 'occupied') {
      await assert.rejects(manager.create('a'), { code: 'OCCUPIED' });
      continue;
    }
    const { taskId } = await manager.create('a');
    at = 1000;
    await manager.status('a', taskId);
    const pending = manager.code('a', taskId, () => authorized);
    if (cause === 'cancel') await manager.cancel('a', taskId);
    if (cause === 'config') config.packetBase = fixtureOrigin('other.example');
    if (cause === 'session') authorized = false;
    if (cause === 'expiry') at += 180000;
    await assert.rejects(manager.create('b'), { code: 'BUSY' });
    finish(SAMPLE_CODE);
    await assert.rejects(pending, { code: 'EXPIRED' });
    assert.equal(restarts, 0);
  }
});

test('同账号手动和后台请求互斥，取码失败后释放占用', async () => {
  let release;
  const request = () => new Promise(resolve => { release = resolve; });
  const a = createNapcatClient({ request });
  const b = createNapcatClient({ request });
  const input = { id: 'same-account', httpApiEnabled: true, httpApiUrl: packetUrl() };
  const first = a.getHttpApiCode(input);
  await assert.rejects(b.getHttpApiCode(input), { code: 'BUSY' });
  release({ data: Buffer.from('not a code') });
  await assert.rejects(first, { code: 'CODE_FAILED' });
  const next = b.getHttpApiCode(input);
  release({ data: Buffer.from(SAMPLE_DATA, 'hex') });
  assert.equal(await next, SAMPLE_CODE);
});
