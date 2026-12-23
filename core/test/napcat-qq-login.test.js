'use strict';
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

const SAMPLE_DATA = '080310001a00222212203430613835306230336638643632386163393431663134303832353765656566';
const SAMPLE_CODE = '40a850b03f8d628ac941f1408257eeef';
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
    napcatBase: 'http://10.0.0.2:2367',
    napcatToken: 'secret-a',
    packetBase: 'http://10.0.0.2:2369',
    packetToken: 'secret-b',
  };
  const saved = sanitizeNapcatConfigInput({
    napcatBase: 'http://10.0.0.3:2367/', napcatToken: '', packetBase: 'https://packet.example:2369', packetToken: 'new-token',
  }, current);
  assert.equal(saved.napcatBase, 'http://10.0.0.3:2367');
  assert.equal(saved.napcatToken, 'secret-a');
  assert.equal(saved.packetBase, 'https://packet.example:2369');
  assert.equal(saved.packetToken, 'new-token');
  assert.equal(saved.enabled, true);
  assert.throws(() => sanitizeNapcatConfigInput({ napcatBase: 'ftp://x', packetBase: 'http://x' }, current));
  assert.throws(() => sanitizeNapcatConfigInput({ napcatBase: 'http://user:pass@x', packetBase: 'http://x' }, current));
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
    httpApiUrl: 'http://192.168.0.103:3001/send_packet?access_token=abc&cmd=LightAppSvc.mini_program_auth.GetCode&data=0803',
  }, {});
  assert.equal(accountConfig.httpApiEnabled, true);
  assert.match(accountConfig.httpApiUrl, /^http:\/\/192\.168\.0\.103:3001\/send_packet\?/);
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
  const target = 'http://192.168.0.103:3001/send_packet?access_token=fixture&cmd=LightAppSvc.mini_program_auth.GetCode&data=0803';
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
  const fixtureToken = 'fixture-napcat-token';
  const client = createNapcatClient({
    qrcode: { toDataURL: async (url, opts) => { qrCalls.push({ url, opts }); return `${PNG_PREFIX}AAAA`; } },
    request: async config => {
      calls.push(config);
      if (config.url.endsWith('/api/auth/login')) {
        const body = typeof config.data === 'string' ? JSON.parse(config.data) : config.data;
        assert.equal(body.hash, createHash('sha256').update(`${fixtureToken}.napcat`).digest('hex'));
        return { status: 200, data: { code: 0, data: { Credential: 'cred-1' } } };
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
        return { status: 200, data: { code: 0, data: { qrcodeurl: 'https://txz.qq.com/p?k=fixture' } } };
      }
      if (config.url.endsWith('/api/QQLogin/CheckLoginStatus')) {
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
      napcatBase: 'http://127.0.0.1:2367',
      napcatToken: fixtureToken,
      packetBase: 'http://127.0.0.1:2369',
      packetToken: fixtureToken,
    }),
  };
  const manager = createNapcatQqLoginManager({ store, client, now: () => clock });
  try {
    const created = await manager.create('owner-a');
    assert.equal(created.status, 'waiting_scan');
    assert.match(created.qrImage, /^data:image\/png;base64,/);
    assert.equal(qrCalls.length, 1);
    assert.equal(qrCalls[0].url, 'https://txz.qq.com/p?k=fixture');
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