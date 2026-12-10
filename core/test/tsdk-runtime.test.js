const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
    OFFICIAL_SHA256,
    OFFICIAL_VERSION,
    TsdkRuntime,
} = require('../src/utils/tsdk-runtime');

function createRuntime(name) {
    return new TsdkRuntime({
        accountId: name,
        dataDir: fs.mkdtempSync(path.join(os.tmpdir(), `qq-farm-${name}-`)),
    });
}

test('loads and validates the matching official WASM', async (t) => {
    const runtime = createRuntime('load');
    t.after(() => runtime.destroy());
    await runtime.init();
    const status = runtime.getStatus();
    assert.equal(status.ready, true);
    assert.equal(status.version, OFFICIAL_VERSION);
    assert.equal(status.wasmSha256, OFFICIAL_SHA256);
    assert.equal(runtime.gameId, 3167);
    assert.equal(runtime.appKey, '0');
    assert.equal(runtime.getResult().length, 64);
});

test('encrypt/decrypt roundtrip and token generation', async (t) => {
    const runtime = createRuntime('crypto');
    t.after(() => runtime.destroy());
    await runtime.init();

    const plain = Buffer.from('qq-farm-tsdk-offline-roundtrip');
    const encrypted = runtime.encrypt(plain);
    assert.notDeepEqual(encrypted, plain);
    assert.deepEqual(runtime.decrypt(encrypted), plain);

    const first = runtime.generateToken(Buffer.from('request-sequence-1'));
    const second = runtime.generateToken(Buffer.from('request-sequence-2'));
    assert.ok(first.token.length > 0);
    assert.ok(second.token.length > 0);
    assert.notEqual(first.token, second.token);
});

test('heartbeat produces typed ACE data and instances remain isolated', async (t) => {
    const first = createRuntime('isolation-a');
    const second = createRuntime('isolation-b');
    t.after(() => {
        first.destroy();
        second.destroy();
    });
    await Promise.all([first.init(), second.init()]);

    first.heartbeatTick();
    const data = first.getDataToServer();
    assert.ok(Buffer.isBuffer(data));
    assert.ok(data.length > 0);
    assert.equal(first.getStatus().heartbeatTicks, 1);
    assert.equal(second.getStatus().heartbeatTicks, 0);
});

test('official wrapper lifecycle hooks update runtime metrics', async (t) => {
    const runtime = createRuntime('lifecycle');
    t.after(() => runtime.destroy());
    await runtime.init();

    runtime.processReceivedData();
    runtime.sendStatus();
    runtime.detectSpeedHack(30000);
    runtime.checkFunctionArray([runtime.getDataToServer], 0);
    assert.equal(runtime.bindUser('test-open-id'), true);
    assert.match(runtime.getEncryptedInitInfo(), /^[a-z0-9+/]+=*$/i);

    const status = runtime.getStatus();
    assert.equal(status.processTicks, 1);
    assert.equal(status.statusReports, 1);
    assert.equal(status.functionChecks, 1);
    assert.equal(status.userBound, true);
});

test('rejects wrong WASM versions and use after destroy', async () => {
    const wrong = new TsdkRuntime({
        accountId: 'bad-wasm',
        wasmPath: path.join(__dirname, '../src/utils/tsdk-legacy.wasm'),
        dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'qq-farm-bad-wasm-')),
    });
    await assert.rejects(wrong.init(), /checksum mismatch/);

    const runtime = createRuntime('destroy');
    await runtime.init();
    runtime.destroy();
    assert.throws(() => runtime.generateToken(Buffer.from('x')), /not ready/);
});

test('wechat platform loads its own paired TSDK build and reports its version', async (t) => {
    const runtime = new TsdkRuntime({
        accountId: 'wx-build',
        platform: 'wx',
        dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'qq-farm-wx-build-')),
    });
    t.after(() => runtime.destroy());
    await runtime.init();
    const status = runtime.getStatus();
    assert.equal(status.platform, 'wx');
    assert.equal(status.version, 'v3.9.0.1796372452');
    assert.equal(status.wasmSha256, '90bc7cad94e5e59c576d2eef0efeb582824ab696002c96f7f42164ddb2df7e64');
    assert.equal(runtime.appId, 'wx5306c5978fdb76e4');
    runtime.bindUser('wx-open-id');
    assert.match(runtime.getEncryptedInitInfo(), /^[a-z0-9+/]+=*$/i);
});

test('a platform build rejects the other platform binary', async () => {
    const runtime = new TsdkRuntime({
        accountId: 'wx-wrong-binary',
        platform: 'wx',
        // QQ 构建的哈希不在微信白名单里：二进制和版本号必须成对使用。
        wasmPath: path.join(__dirname, '../src/utils/tsdk-v3.9.0.wasm'),
        dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'qq-farm-wx-wrong-')),
    });
    await assert.rejects(runtime.init(), /checksum mismatch/);
});
