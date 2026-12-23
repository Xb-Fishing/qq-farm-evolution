'use strict';
const fixtureOrigin = (host = 'login.example', protocol = 'https:') => `${protocol}//${host}`;
function packetUrl(value = 'mock') {
  const target = new URL('/send_packet', fixtureOrigin());
  target.searchParams.set('access_token', value);
  target.searchParams.set('cmd', 'LightAppSvc.mini_program_auth.GetCode');
  target.searchParams.set('data', '0803');
  return target.href;
}
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const temp = fs.realpathSync(os.tmpdir());
const dataDir = fs.mkdtempSync(path.resolve(temp, 'farm-napcat-store-'));
const previous = process.env.FARM_DATA_DIR;
process.env.FARM_DATA_DIR = dataDir;
test.after(() => {
  if (previous === undefined) delete process.env.FARM_DATA_DIR; else process.env.FARM_DATA_DIR = previous;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('NapCat 扫码配置读写并持久化到 store.json', () => {
  const store = require('../src/models/store');
  const defaults = store.getNapcatLoginConfig();
  assert.equal(defaults.enabled, false);
  assert.equal(defaults.napcatBase, '');
  assert.equal(defaults.napcatToken, '');
  assert.equal(defaults.packetBase, '');
  assert.equal(defaults.packetToken, '');
  assert.equal(defaults.httpApiEnabled, undefined);
  assert.equal(defaults.httpApiUrl, undefined);
  const saved = store.setNapcatLoginConfig({
    enabled: false,
    napcatBase: fixtureOrigin('service5.example:2367', 'https:'),
    napcatToken: 'token-a',
    packetBase: fixtureOrigin('service5.example:2369', 'https:'),
    packetToken: 'token-b',
  });
  assert.equal(saved.napcatBase, fixtureOrigin('service5.example:2367', 'https:'));
  assert.equal(saved.enabled, false);
  assert.equal(saved.httpApiEnabled, undefined);
  assert.equal(store.getNapcatLoginConfig().packetToken, 'token-b');
  assert.equal(store.getNapcatLoginConfig().packetCmd, defaults.packetCmd);
  const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'store.json'), 'utf8'));
  assert.equal(raw.napcatLogin.napcatToken, 'token-a');
  assert.equal(raw.napcatLogin.httpApiUrl, undefined);
  assert.equal(store.setNapcatLoginConfig({ napcatToken: '' }).napcatToken, '');
  assert.equal(store.setNapcatLoginConfig({ napcatBase: '', napcatToken: '', packetBase: '', packetToken: '' }).napcatBase, '');

  const gatewayDefaults = store.getQqAuthGatewayConfig();
  assert.equal(gatewayDefaults, null);
  const gateway = store.setQqAuthGatewayConfig({
    enabled: true,
    endpoint: fixtureOrigin('auth.example', 'https:'),
    signature: 'SyntheticGatewaySignature0123456789',
  });
  assert.deepEqual(gateway, {
    enabled: true,
    endpoint: fixtureOrigin('auth.example', 'https:'),
    signature: 'SyntheticGatewaySignature0123456789',
  });
  assert.equal(store.getQqAuthGatewayConfig().enabled, true);
  const rawWithGateway = JSON.parse(fs.readFileSync(path.join(dataDir, 'store.json'), 'utf8'));
  assert.equal(rawWithGateway.qqAuthGateway.signature, 'SyntheticGatewaySignature0123456789');

  const bot = store.addOrUpdateAccount({
    name: 'HTTP Bot',
    platform: 'qq',
    code: 'old-code',
    httpApiEnabled: true,
    httpApiUrl: packetUrl(),
  }).accounts.at(-1);
  assert.equal(bot.httpApiEnabled, true);
  assert.equal(bot.httpApiUrl, packetUrl());
  store.addOrUpdateAccount({ id: bot.id, httpApiEnabled: false, httpApiUrl: '' });
  const reloaded = store.getAccounts().accounts.find(account => String(account.id) === String(bot.id));
  assert.equal(reloaded.httpApiEnabled, false);
  assert.equal(reloaded.httpApiUrl, '');
});
