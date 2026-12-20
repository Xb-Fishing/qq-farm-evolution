'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ensureDataDir, secureRuntimeDataTree } = require('../src/config/runtime-paths');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-runtime-modes-'));
  const before = process.env.FARM_DATA_DIR;
  const root = path.join(dir, 'data');
  process.env.FARM_DATA_DIR = root;
  t.after(() => {
    if (before === undefined) delete process.env.FARM_DATA_DIR;
    else process.env.FARM_DATA_DIR = before;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return root;
}

function recordWrites(t) {
  const writes = [];
  const original = fs.chmodSync;
  t.mock.method(fs, 'chmodSync', (entry, mode) => {
    writes.push([entry, mode]);
    return original(entry, mode);
  });
  return writes;
}

test('a repeat start checks the complete data tree without rewriting private modes', t => {
  const root = fixture(t);
  assert.equal(ensureDataDir(), root);
  const files = [];
  for (let i = 0; i < 12; i++) {
    const dir = path.join(root, 'history', String(i));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (let j = 0; j < 16; j++) {
      const file = path.join(dir, String(j));
      fs.writeFileSync(file, 'unchanged', { mode: 0o600 });
      files.push(file);
    }
  }
  const writes = recordWrites(t);
  assert.equal(secureRuntimeDataTree(), root);
  assert.equal(ensureDataDir(), root);
  assert.equal(writes.length, 0);
  for (const file of files) assert.equal(fs.readFileSync(file, 'utf8'), 'unchanged');
});

test('repair unusual directory and file modes on the next start, with no other writes', t => {
  const root = fixture(t);
  const dir = path.join(root, 'nested');
  const file = path.join(dir, 'settings.json');
  const fine = path.join(dir, 'history.json');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, '{}', { mode: 0o600 });
  fs.writeFileSync(fine, '{}', { mode: 0o600 });
  secureRuntimeDataTree();
  if (process.platform !== 'win32') {
    for (const [target, mode] of [[root, 0o750], [dir, 0o1700], [file, 0o644]]) fs.chmodSync(target, mode);
  }
  const writes = recordWrites(t);
  secureRuntimeDataTree();
  const expected = process.platform === 'win32' ? [] : [[root, 0o700], [dir, 0o700], [file, 0o600]];
  assert.deepEqual(writes, expected);
  for (const [target, mode] of writes) assert.equal(fs.statSync(target).mode & 0o7777, mode);
  fs.chmodSync(file, 0o400);
  assert.equal(fs.statSync(file).mode & 0o200, 0);
  writes.length = 0;
  secureRuntimeDataTree();
  assert.deepEqual(writes, [[file, 0o600]]);
  assert.equal(fs.statSync(file).mode & 0o200, 0o200);
  secureRuntimeDataTree();
  assert.equal(writes.length, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), '{}');
});

test('do not descend through links or change the mode of an external target', t => {
  const root = fixture(t);
  const other = path.join(path.dirname(root), 'other');
  const outside = path.join(other, 'untouched');
  fs.mkdirSync(other);
  fs.writeFileSync(outside, 'outside');
  ensureDataDir();
  fs.chmodSync(outside, 0o400);
  if (process.platform !== 'win32') {
    fs.symlinkSync(outside, path.join(root, 'file'));
    fs.symlinkSync(path.join(root, 'missing'), path.join(root, 'stale'));
    fs.symlinkSync(root, path.join(root, 'loop'));
  }
  fs.symlinkSync(other, path.join(root, 'other'), 'junction');
  secureRuntimeDataTree();
  assert.equal(fs.readFileSync(outside, 'utf8'), 'outside');
  assert.equal(fs.statSync(outside).mode & 0o200, 0);
  fs.chmodSync(outside, 0o600);
});

test('all entries are checked before returning, even when a sibling disappears', t => {
  const root = fixture(t);
  ensureDataDir();
  for (let i = 0; i < 97; i++) fs.writeFileSync(path.join(root, String(i)), 'ok', { mode: 0o600 });
  const lookup = fs.lstatSync;
  const seen = new Set();
  t.mock.method(fs, 'lstatSync', file => {
    seen.add(path.basename(file));
    if (path.basename(file) === '37') fs.unlinkSync(file);
    return lookup(file);
  });
  assert.equal(secureRuntimeDataTree(), root);
  assert.equal(seen.size, 97);
  assert.equal(fs.existsSync(path.join(root, '37')), false);
});

test('the runtime waits for data checks before starting providers or loading account modules', t => {
  const root = fixture(t);
  const source = `
    const events = [];
    const replace = (name, exports) => {
      const id = require.resolve(name);
      require.cache[id] = { id, filename: id, loaded: true, exports };
    };
    replace('./src/runtime/approved-runtime-entry', { routeApprovedRuntime() { events.push('route'); } });
    const paths = require('./src/config/runtime-paths');
    replace('./src/config/runtime-paths', { secureRuntimeDataTree() {
      events.push('check');
      if (paths.secureRuntimeDataTree() === process.env.FARM_DATA_DIR) events.push('done');
    } });
    replace('./src/runtime/optional-module-provider', { start() { events.push('provider'); } });
    replace('./src/controllers/admin', {});
    replace('./src/runtime/runtime-engine', { createRuntimeEngine() {
      return { async start() { events.push('main'); } };
    } });
    replace('./src/capture/index', { async startCaptureServer() {
      events.push('capture');
      return { config: {}, log: { info() {} } };
    } });
    replace('./src/capture/ip-utils', { resolveAdvertiseAddresses() { return { addresses: [] }; } });
    replace('./src/services/logger', { createModuleLogger() { return {}; } });
    const load = require('node:module')._load;
    require('node:module')._load = function(name, ...args) {
      if (name === './src/core/worker') { events.push('worker'); return {}; }
      return load.call(this, name, ...args);
    };
    require('./client.js');
    process.once('beforeExit', () => process.stdout.write(events.join(',')));
  `;
  for (const [entry, flags] of [
    ['worker', { FARM_WORKER: '1' }],
    ['main', { FARM_RUNTIME_MODE: 'thread' }],
    ['capture', { FARM_CAPTURE_SERVER: '1' }],
  ]) {
    const result = execFileSync(process.execPath, ['-e', source], {
      cwd: path.resolve(__dirname, '..'),
      env: { PATH: process.env.PATH, FARM_DATA_DIR: root, ...flags },
      encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.trim(), `route,check,done,provider,${entry}`);
  }
});
