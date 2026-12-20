'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { registerAdminPublicInfoRoutes } = require('../src/controllers/admin-public-info-routes');

test('版本与登录页更新日志读取同一安装，不依赖外站或当前工作目录', async t => {
  const routes = new Map();
  registerAdminPublicInfoRoutes({ app: { get(name, handler) { routes.set(name, handler); } } });
  const fail = () => { throw new Error('unexpected network'); };
  t.mock.method(http, 'request', fail);
  t.mock.method(https, 'request', fail);
  const read = async name => {
    let value;
    const response = { status(code) { assert.equal(code, 200); return this; }, json(body) { value = body; } };
    await routes.get(name)({}, response);
    assert.equal(value.ok, true);
    return value.data;
  };
  const info = await read('/api/ping');
  const text = await read('/api/changelog');
  assert.equal(info.version, require('../package.json').version);
  assert.equal(text, fs.readFileSync(path.join(__dirname, '../../docs/CHANGELOG.md'), 'utf8'));
  assert.equal(text.match(/^## v(\d+\.\d+\.\d+)\b/m)?.[1], info.version);
});
