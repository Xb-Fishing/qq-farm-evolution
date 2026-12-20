'use strict';
// Single-owner initialization and compatibility with existing data.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../..');
const USER_STORE_PATH = require.resolve('../src/models/user-store');
const RUNTIME_PATHS_PATH = require.resolve('../src/config/runtime-paths');
const SESSION_MANAGER_PATH = require.resolve('../src/controllers/admin-session-manager');
const ADMIN_ENV_KEYS = ['FARM_ADMIN_USERNAME', 'FARM_ADMIN_PASSWORD', 'ADMIN_PASSWORD'];
const TEST_ENV_KEYS = ['FARM_DATA_DIR', ...ADMIN_ENV_KEYS];
const tempDirs = new Set();
let originalEnv;

test.beforeEach(() => {
    originalEnv = Object.fromEntries(TEST_ENV_KEYS.map(key => [key, process.env[key]]));
});

test.afterEach(() => {
    for (const mod of [USER_STORE_PATH, RUNTIME_PATHS_PATH, SESSION_MANAGER_PATH]) delete require.cache[mod];
    for (const key of TEST_ENV_KEYS) {
        if (originalEnv[key] === undefined) delete process.env[key];
        else process.env[key] = originalEnv[key];
    }
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
    tempDirs.clear();
});

// user-store 在 require 时固化数据文件路径并执行 initConfiguredAdmin()，
// 因此每个场景都必须：清掉管理员环境 -> 设 FARM_DATA_DIR -> 清缓存后重新 require。
function loadStore(dataDir, envPatch = {}) {
    for (const key of ADMIN_ENV_KEYS) delete process.env[key];
    process.env.FARM_DATA_DIR = dataDir;
    Object.assign(process.env, envPatch);
    for (const mod of [USER_STORE_PATH, RUNTIME_PATHS_PATH]) delete require.cache[mod];
    // ensureDataDir() 会在后续调用时读取环境，因此隔离目录必须保持到场景结束。
    return require(USER_STORE_PATH);
}

function freshDir(label) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `farm-bootstrap-${label}-`));
    tempDirs.add(dir);
    return dir;
}

function readJson(dir, name) {
    return JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
}

// ─── 管理员初始化 ───

test('全新数据目录：宿主环境变量初始化管理员，登录不需要卡密', () => {
    const dir = freshDir('admin-init');
    const store = loadStore(dir, {
        FARM_ADMIN_USERNAME: 'hostadmin',
        FARM_ADMIN_PASSWORD: 'Str0ngPass!01',
    });

    const users = readJson(dir, 'users.json').users;
    assert.equal(users.length, 1);
    assert.equal(users[0].role, 'admin');
    assert.equal(users[0].username, 'hostadmin');
    assert.ok(!('password' in users[0] && users[0].password.length < 60), '密码必须存哈希而非明文');

    const login = store.validateUser('hostadmin', 'Str0ngPass!01', '127.0.0.11');
    assert.equal(login.error, undefined);
    assert.equal(login.role, 'admin');
    assert.equal(login.cardCode, null, '管理员登录不需要卡密');
    assert.equal(store.getUserCount(), 1);
});

test('无环境变量：不创建任何管理员，登录被拒绝（无默认口令）', () => {
    const dir = freshDir('admin-none');
    const store = loadStore(dir);

    assert.equal(store.getUserCount(), 0);
    assert.equal(readJson(dir, 'users.json').users.length, 0);
    const login = store.validateUser('admin', 'admin', '127.0.0.12');
    assert.equal(login.error, 'invalid_credentials');
});

test('合法用户名及两类以上密码组合均可初始化并登录（包括长度边界）', () => {
    for (const [username, password] of [
        ['adm', 'ab1234'],
        ['farm_admin', 'Abcdef'],
        ['123456', 'ABC124'],
        ['bootadmin', 'abc!@#'],
        ['bootadmin', '123!@#'],
        ['bootadmin', 'Abc123!'],
        ['a'.repeat(32), 'Ab'.repeat(64)],
    ]) {
        const dir = freshDir('admin-valid');
        const store = loadStore(dir, { FARM_ADMIN_USERNAME: username, FARM_ADMIN_PASSWORD: password });
        assert.equal(store.getUserCount(), 1);
        assert.equal(store.validateUser(username, password, '127.0.0.13').role, 'admin');
    }
});

test('非法初始化配置：日志区分用户名和密码原因，拒绝创建且不泄露口令', (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    for (const [username, password, expected] of [
        ['ab', 'Str0ngPass!02', ['FARM_ADMIN_USERNAME', '3-32位']],
        ['a'.repeat(33), 'Str0ngPass!02', ['FARM_ADMIN_USERNAME', '3-32位']],
        ['管理员123', 'Str0ngPass!02', ['FARM_ADMIN_USERNAME', '不能包含中文']],
        ['farm-admin', 'Str0ngPass!02', ['FARM_ADMIN_USERNAME', '连字符']],
        ['farm admin', 'Str0ngPass!02', ['FARM_ADMIN_USERNAME', '空格']],
        ['admin!', 'Str0ngPass!02', ['FARM_ADMIN_USERNAME', '特殊符号']],
        ['bootadmin', 'Ab1!x', ['FARM_ADMIN_PASSWORD', '密码长度至少6位']],
        ['bootadmin', 'Ab1!'.repeat(33), ['FARM_ADMIN_PASSWORD', '密码长度不能超过128位']],
        ['bootadmin', '24681357', ['FARM_ADMIN_PASSWORD', '至少两种']],
        ['bootadmin', 'AbC123', ['FARM_ADMIN_PASSWORD', '密码过于简单']],
        ['bad-admin', '123456', ['FARM_ADMIN_USERNAME', 'FARM_ADMIN_PASSWORD', '至少两种', '密码过于简单']],
    ]) {
        warn.mock.resetCalls();
        const dir = freshDir('admin-invalid');
        const store = loadStore(dir, { FARM_ADMIN_USERNAME: username, FARM_ADMIN_PASSWORD: password });
        assert.equal(store.getUserCount(), 0, '不合格配置不得创建管理员');
        assert.equal(readJson(dir, 'users.json').users.length, 0);
        assert.equal(store.validateUser(username, password, '127.0.0.13').error, 'invalid_credentials');
        assert.equal(warn.mock.callCount(), 1);
        const message = warn.mock.calls[0].arguments.join(' ');
        assert.match(message, /已拒绝创建/);
        for (const reason of expected) assert.ok(message.includes(reason), `日志应包含 ${reason}`);
        if (!expected.includes('FARM_ADMIN_PASSWORD')) assert.ok(!message.includes('FARM_ADMIN_PASSWORD'), '仅用户名不合格时不应归因于密码');
        if (!expected.includes('FARM_ADMIN_USERNAME')) assert.ok(!message.includes('FARM_ADMIN_USERNAME'), '仅密码不合格时不应归因于用户名');
        assert.ok(!message.includes(password), '日志不得包含原始密码');
    }
});

test('兼容 ADMIN_PASSWORD：弱密码日志标明实际配置项，合法密码仍能初始化', (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const invalidDir = freshDir('admin-legacy-invalid');
    assert.equal(loadStore(invalidDir, { FARM_ADMIN_USERNAME: 'bootadmin', ADMIN_PASSWORD: '123456' }).getUserCount(), 0);
    const message = warn.mock.calls[0].arguments.join(' ');
    assert.match(message, /ADMIN_PASSWORD：.*密码过于简单/);
    assert.ok(!message.includes('FARM_ADMIN_PASSWORD'));
    assert.ok(!message.includes('123456'));

    const validDir = freshDir('admin-legacy-valid');
    const store = loadStore(validDir, { FARM_ADMIN_USERNAME: 'bootadmin', ADMIN_PASSWORD: 'Str0ngPass!02' });
    assert.equal(store.validateUser('bootadmin', 'Str0ngPass!02', '127.0.0.13').role, 'admin');
});

test('已有管理员不被不同环境覆盖：重载后原管理员仍可登录，新环境用户不存在', () => {
    const dir = freshDir('admin-keep');
    loadStore(dir, { FARM_ADMIN_USERNAME: 'firstadmin', FARM_ADMIN_PASSWORD: 'Str0ngPass!03' });

    const reloaded = loadStore(dir, { FARM_ADMIN_USERNAME: 'secondadmin', FARM_ADMIN_PASSWORD: 'OtherPass!04' });
    assert.equal(reloaded.getUserCount(), 1, '不得新增或覆盖管理员');
    assert.equal(reloaded.validateUser('firstadmin', 'Str0ngPass!03', '127.0.0.14').role, 'admin');
    assert.equal(reloaded.validateUser('secondadmin', 'OtherPass!04', '127.0.0.15').error, 'invalid_credentials');
});

test('legacy users and commercial operations cannot be used in a single-owner installation', () => {
    const dir = freshDir('legacy-users');
    const ownerUsername = 'firstadmin';
    const ownerPassword = 'Str0ngPass!03';
    loadStore(dir, { FARM_ADMIN_USERNAME: ownerUsername, FARM_ADMIN_PASSWORD: ownerPassword });
    const userFile = path.resolve(dir, 'users.json');
    const cardFile = path.resolve(dir, 'cards.json');
    assert.equal(path.dirname(userFile), dir);
    assert.equal(path.dirname(cardFile), dir);
    const { users } = readJson(dir, 'users.json');
    const legacy = { ...users[0], username: 'legacyguest', role: 'user' };
    const anotherAdmin = { ...users[0], username: 'anotheradmin' };
    const cardBytes = '{"cards":[{"code":"legacy-example","enabled":true}]}';
    fs.writeFileSync(userFile, JSON.stringify({ users: [...users, legacy, anotherAdmin] }));
    fs.writeFileSync(cardFile, cardBytes);
    const store = loadStore(dir, { FARM_ADMIN_USERNAME: ownerUsername });
    assert.equal(store.validateUser(legacy.username, ownerPassword, '127.0.0.17').error, 'invalid_credentials');
    assert.equal(store.validateUser(anotherAdmin.username, ownerPassword, '127.0.0.18').error, 'invalid_credentials');
    assert.equal(store.isPanelOwner(legacy), false);
    assert.equal(store.isPanelOwner(anotherAdmin), false);
    assert.equal(store.isPanelOwner(users[0]), true);
    assert.equal(store.validateUser(ownerUsername, ownerPassword, '127.0.0.19').role, 'admin');
    for (const name of ['registerUser', 'renewUser', 'createCard', 'createCardsBatch', 'claimCardByUA', 'resetPasswordByCard']) {
        assert.equal(store[name], undefined);
    }
    assert.equal(fs.readFileSync(cardFile, 'utf8'), cardBytes);
});

test('owner sessions still authenticate while old user sessions and commercial routes are unavailable', () => {
    const dir = freshDir('owner-session');
    const owner = { username: 'ownerfixture', role: 'admin' };
    const other = { username: 'legacyguest', role: 'user' };
    const store = loadStore(dir, { FARM_ADMIN_USERNAME: owner.username, FARM_ADMIN_PASSWORD: 'FixturePass!01' });
    const sessionFile = path.resolve(dir, 'admin-sessions.json');
    assert.equal(path.dirname(sessionFile), dir);
    fs.writeFileSync(sessionFile, JSON.stringify([
        { token: 'old-owner', user: owner },
        { token: 'old-user', user: other },
    ]));
    const logger = { warn() {}, info() {} };
    const manager = require(SESSION_MANAGER_PATH).createAdminSessionManager({ logger });
    assert.equal(manager.hasToken('old-owner'), true);
    assert.equal(manager.getSession('old-user'), null);
    assert.equal(manager.createAdminSession(other), null);
    const handlers = new Map();
    require('../src/controllers/admin-auth-routes').registerAdminAuthRoutes({
        app: { post: (route, ...handlersForRoute) => handlers.set(route, handlersForRoute) },
        logger, userStore: store, requireAdminToken: manager.requireAdminToken,
        createAdminSession: manager.createAdminSession,
    });
    assert.deepEqual([...handlers.keys()], ['/api/login', '/api/user/change-password']);
    const request = { headers: { 'x-admin-token': 'old-owner' } };
    manager.requireAdminToken(request, {}, () => assert.deepEqual(request.currentUser, owner));
});

// ─── docker compose 转发（有 docker compose CLI 才跑，无需 daemon）───

function composeAvailable() {
    try {
        execFileSync('docker', ['compose', 'version'], { stdio: 'ignore' });
        return true;
    } catch {
        return false;
    }
}

test('compose 默认只映射面板端口，保留数据挂载和重启策略，转发可选初始化变量', { skip: !composeAvailable() }, () => {
    const composeFile = path.join(ROOT, 'docker-compose.yml');
    const isolatedEnvFile = path.join(freshDir('compose-config'), '.env');
    fs.writeFileSync(isolatedEnvFile, '');
    const composeArgs = ['compose', '--env-file', isolatedEnvFile, '-f', composeFile, 'config'];
    const baseEnv = { PATH: process.env.PATH, HOME: process.env.HOME };

    const rendered = JSON.parse(execFileSync('docker', [...composeArgs, '--format', 'json'], { env: baseEnv }));
    const panel = rendered.services['qq-farm-bot'];
    assert.deepEqual(panel.ports.map(port => [Number(port.published), port.target, port.protocol]), [[3007, 3007, 'tcp']]);
    assert(panel.volumes.some(v => v.type === 'bind' && v.target === '/app/core/data'));
    assert.equal(panel.restart, 'unless-stopped');

    const forwarded = execFileSync('docker', composeArgs, {
        env: { ...baseEnv, FARM_ADMIN_USERNAME: 'synthetic-bootstrap-admin', FARM_ADMIN_PASSWORD: 'synthetic-bootstrap-pass' },
    }).toString();
    assert.match(forwarded, /FARM_ADMIN_USERNAME: synthetic-bootstrap-admin/);
    assert.match(forwarded, /FARM_ADMIN_PASSWORD: synthetic-bootstrap-pass/);

    const unset = execFileSync('docker', composeArgs, { env: baseEnv }).toString();
    assert.match(unset, /FARM_ADMIN_USERNAME: ""/);
    assert.match(unset, /FARM_ADMIN_PASSWORD: ""/);
});

function sessionFixtureSecret() {
    return 'Session_' + require('node:crypto').randomBytes(14).toString('hex') + '7';
}

test('高频临时检查不挤掉浏览器，持久设备按最近使用保留，重启与主动退出一致', (t) => {
    const dir = freshDir('session-limit');
    const owner = { username: 'ownerfixture', role: 'admin' };
    loadStore(dir, { FARM_ADMIN_USERNAME: owner.username, FARM_ADMIN_PASSWORD: sessionFixtureSecret() });
    const store = require(SESSION_MANAGER_PATH);
    const logger = { info() {}, warn() {} };
    const sockets = new Map();
    const manager = store.createAdminSessionManager({ logger, getIo: () => ({ sockets: { sockets } }) });
    const saved = Array.from({ length: 20 }, () => manager.createAdminSession(owner));
    const file = path.join(dir, 'admin-sessions.json');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const checks = Array.from({ length: 55 }, () => manager.createAdminSession(owner, { temporarySession: true }));
    assert(saved.every(token => manager.hasToken(token)));
    assert.equal(checks.filter(token => manager.hasToken(token)).length, 8);
    assert.deepEqual(readJson(dir, 'admin-sessions.json').map(item => item.token), saved);
    let next = 0;
    manager.requireAdminToken({ headers: { 'x-admin-token': saved[0] } }, {}, () => next++);
    assert.equal(next, 1);
    manager.createAdminSession(owner);
    assert(manager.hasToken(saved[0]));
    assert(!manager.hasToken(saved[1]));
    const restarted = store.createAdminSessionManager({ logger });
    assert(restarted.hasToken(saved[0]));
    assert(!restarted.hasToken(saved[1]));
    assert(!checks.some(token => restarted.hasToken(token)));
    assert.equal(readJson(dir, 'admin-sessions.json').length, 20);
    let closed = 0;
    sockets.set(1, { data: { adminToken: checks.at(-1) }, disconnect() { closed++; } });
    t.mock.timers.tick(600000);
    assert.equal(closed, 1);
    assert(!checks.some(token => manager.hasToken(token)));
    restarted.invalidateAdminSessionAndDisconnect(saved[0]);
    const after = store.createAdminSessionManager({ logger });
    assert(!after.hasToken(saved[0]));
    assert(after.hasToken(saved[2]));
    const response = { status(code) { assert.equal(code, 401); return this; }, json(body) { assert.equal(body.code, 'ADMIN_SESSION_INVALID'); } };
    after.requireAdminToken({ headers: { 'x-admin-token': saved[0] } }, response, () => assert.fail('session already revoked'));
});

test('临时会话同样验证口令，改密成功撤销全部旧设备，失败保留原登录', () => {
    const dir = freshDir('session-revoke');
    const username = 'sessionfixture';
    const password = sessionFixtureSecret();
    const userStore = loadStore(dir, { FARM_ADMIN_USERNAME: username, FARM_ADMIN_PASSWORD: password });
    const logger = { info() {}, warn() {} };
    const manager = require(SESSION_MANAGER_PATH).createAdminSessionManager({ logger });
    const handlers = new Map();
    require('../src/controllers/admin-auth-routes').registerAdminAuthRoutes({
        app: { post: (route, ...all) => handlers.set(route, all.at(-1)) }, logger, userStore, ...manager,
    });
    const invoke = (route, body, currentUser) => {
        const res = { status(code) { this.code = code; return this; }, json(data) { this.data = data; } };
        handlers.get('/api/' + route)({ body, headers: {}, currentUser }, res);
        return res.data;
    };
    assert.equal(invoke('login', { username, password: sessionFixtureSecret(), temporarySession: true }).ok, false);
    const device = invoke('login', { username, password }).data.token;
    const temp = invoke('login', { username, password, temporarySession: true }).data.token;
    assert.deepEqual(readJson(dir, 'admin-sessions.json').map(row => row.token), [device]);
    const change = oldPassword => invoke('user/change-password', { oldPassword, newPassword: sessionFixtureSecret() }, manager.getSession(device));
    assert(!change(sessionFixtureSecret()).ok);
    assert(manager.hasToken(device) && manager.hasToken(temp));
    assert(change(password).ok);
    assert(!manager.hasToken(device) && !manager.hasToken(temp));
    assert.deepEqual(readJson(dir, 'admin-sessions.json'), []);
});
