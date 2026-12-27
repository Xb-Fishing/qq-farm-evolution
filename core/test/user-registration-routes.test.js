'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const USER_STORE_PATH = require.resolve('../src/models/user-store');
const RUNTIME_PATHS_PATH = require.resolve('../src/config/runtime-paths');
const AUTH_ROUTES_PATH = require.resolve('../src/controllers/admin-auth-routes');
const USER_ROUTES_PATH = require.resolve('../src/controllers/admin-user-routes');
const ENV_KEYS = ['FARM_DATA_DIR', 'FARM_ADMIN_USERNAME', 'FARM_ADMIN_PASSWORD', 'FARM_REGISTRATION_ENABLED'];
let originalEnv;
let tempDir;

test.beforeEach(() => {
    originalEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-registration-'));
});

test.afterEach(() => {
    for (const mod of [USER_STORE_PATH, RUNTIME_PATHS_PATH, AUTH_ROUTES_PATH, USER_ROUTES_PATH]) delete require.cache[mod];
    for (const key of ENV_KEYS) {
        if (originalEnv[key] === undefined) delete process.env[key];
        else process.env[key] = originalEnv[key];
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
});

function loadStore() {
    process.env.FARM_DATA_DIR = tempDir;
    process.env.FARM_ADMIN_USERNAME = 'routeadmin';
    process.env.FARM_ADMIN_PASSWORD = 'Str0ngPass!03';
    for (const mod of [USER_STORE_PATH, RUNTIME_PATHS_PATH]) delete require.cache[mod];
    return require(USER_STORE_PATH);
}

function capturePostRoutes(userStore, handlers, options = {}) {
    const all = { post: new Map(), get: new Map(), delete: new Map() };
    const app = { post: (route, ...fns) => all.post.set(route, fns.at(-1)) };
    require(AUTH_ROUTES_PATH).registerAdminAuthRoutes({
        app,
        logger: { warn() {}, info() {} },
        userStore,
        requireAdminToken: (_req, _res, next) => next(),
        createAdminSession: user => `token:${user.username}`,
        invalidateAdminSessions() {},
    });
    if (options.adminRoutes) {
        const adminApp = {
            get: (route, ...fns) => all.get.set(route, fns.at(-1)),
            post: (route, ...fns) => all.post.set(route, fns.at(-1)),
            delete: (route, ...fns) => all.delete.set(route, fns.at(-1)),
        };
        require(USER_ROUTES_PATH).registerAdminUserRoutes({
            app: adminApp,
            requireAdminToken: (_req, _res, next) => next(),
            requireAdminRole: (_req, _res, next) => next(),
            userStore,
            adminLogger: { warn() {}, info() {} },
            invalidateAdminSessions() {},
        });
    }
    return all;
}

function invoke(handler, { body = {}, params = {}, currentUser } = {}) {
    const res = { statusCode: 200, data: null, status(code) { this.statusCode = code; return this; }, json(data) { this.data = data; return this; } };
    handler({ body, params, headers: {}, currentUser, socket: { remoteAddress: '127.0.0.1' }, connection: {} }, res);
    return res;
}

test('公开注册路由：无邀请码进入待审核，管理员审核后可登录', () => {
    const userStore = loadStore();
    const routes = capturePostRoutes(userStore, null, { adminRoutes: true });
    const post = invoke(routes.post.get('/api/register'), { body: { username: 'routeuser', password: 'UserPass!01' } });
    assert.equal(post.statusCode, 200);
    assert.equal(post.data.ok, true);
    assert.equal(post.data.data.status, 'pending');
    assert.equal(userStore.validateUser('routeuser', 'UserPass!01', '127.0.0.30').error, 'pending_approval');

    const users = invoke(routes.get.get('/api/admin/users'), { currentUser: { username: 'routeadmin', role: 'admin' } });
    assert.equal(users.data.ok, true);
    assert.ok(users.data.data.some(user => user.username === 'routeuser' && user.status === 'pending'));

    const approve = invoke(routes.post.get('/api/admin/users/:username/approve'), { params: { username: 'routeuser' }, currentUser: { username: 'routeadmin', role: 'admin' } });
    assert.equal(approve.data.ok, true);
    assert.equal(userStore.validateUser('routeuser', 'UserPass!01', '127.0.0.31').role, 'user');
});

test('注册开关、邀请码接口与到期设置接口可用', () => {
    const userStore = loadStore();
    const routes = capturePostRoutes(userStore, null, { adminRoutes: true });
    const invite = invoke(routes.get.get('/api/admin/invite-codes'), { currentUser: { username: 'routeadmin', role: 'admin' } });
    assert.deepEqual(invite.data, { ok: true, data: [] });
    const created = invoke(routes.post.get('/api/admin/invite-codes'), {
        body: { description: 'test', maxUses: 1, expiresInDays: 7 },
        currentUser: { username: 'routeadmin', role: 'admin' },
    });
    assert.equal(created.data.ok, true);
    const code = created.data.data.code;
    const registered = invoke(routes.post.get('/api/register'), { body: { username: 'codeuser', password: 'UserPass!02', inviteCode: code } });
    assert.equal(registered.data.data.status, 'active');

    const expiry = invoke(routes.post.get('/api/admin/users/:username/expiry'), {
        params: { username: 'codeuser' },
        body: { option: '90d' },
        currentUser: { username: 'routeadmin', role: 'admin' },
    });
    assert.equal(expiry.data.ok, true);
    assert.ok(Math.abs(Math.round((expiry.data.data.expiresAt - Date.now()) / 86400000)) === 90);

    process.env.FARM_REGISTRATION_ENABLED = '0';
    const closed = invoke(routes.post.get('/api/register'), { body: { username: 'closeduser', password: 'UserPass!03' } });
    assert.equal(closed.statusCode, 403);
});
