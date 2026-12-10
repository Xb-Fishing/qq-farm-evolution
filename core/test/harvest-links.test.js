const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-harvest-links-'));
process.env.FARM_DATA_DIR = dataDir;
const accountsFile = path.join(dataDir, 'accounts.json');
const store = require('../src/models/store');
const { createAdminAccountAccess } = require('../src/controllers/admin-account-access');
const { registerHarvestLinkRoutes } = require('../src/controllers/admin-account-routes');

test.beforeEach(() => fs.writeFileSync(accountsFile, JSON.stringify({ accounts: [], nextId: 1 })));
test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

function addAccount({ username = 'alice', platform = 'qq', ...fields } = {}) {
  return store.addOrUpdateAccount({ username, platform, ...fields }).accounts.at(-1).id;
}

function registerRoutes() {
  const routes = new Map();
  const access = createAdminAccountAccess({ store });
  registerHarvestLinkRoutes({
    app: {
      get: (route, handler) => routes.set(`GET ${route}`, handler),
      put: (route, handler) => routes.set(`PUT ${route}`, handler),
    },
    store,
    canAccessAccount: access.canAccessAccount,
  });

  return (method, accountId, { body, currentUser = { username: 'alice', role: 'user' }, header } = {}) => {
    const response = {
      statusCode: 200,
      status(value) { this.statusCode = value; return this; },
      json(value) { this.body = value; return this; },
    };
    routes.get(`${method} /api/accounts/:id/harvest-link`)({
      params: { id: accountId }, body, currentUser, headers: { 'x-account-id': header },
    }, response);
    return response;
  };
}

test('settings derive account roles from one-way links and restrict selection to authorized accounts', () => {
  const alt = addAccount();
  const secondAlt = addAccount();
  const main = addAccount();
  const otherPlatform = addAccount({ platform: 'wx' });
  const otherOwner = addAccount({ username: 'bob' });
  const call = registerRoutes();

  assert.deepEqual(call('GET', alt, { header: otherOwner }).body.data, {
    mainAccountId: null, altAccountIds: [], eligibleMainAccountIds: [secondAlt, main],
  });
  assert.equal(call('GET', alt, { currentUser: null }).statusCode, 401);
  assert.equal(call('GET', otherOwner, { header: alt }).statusCode, 403);
  assert.equal(call('PUT', otherOwner, { body: { mainAccountId: alt } }).statusCode, 403);
  assert.equal(call('PUT', alt, { body: { mainAccountId: otherOwner } }).statusCode, 403);
  assert.equal(call('PUT', alt, {
    body: { mainAccountId: otherOwner }, currentUser: { username: 'admin', role: 'admin' },
  }).statusCode, 409);
  assert.equal(call('PUT', alt, { body: { mainAccountId: otherPlatform } }).statusCode, 409);
  assert.equal(call('PUT', alt, { body: { mainAccountId: alt } }).statusCode, 400);
  assert.equal(call('PUT', alt, { body: { mainAccountId: {} } }).statusCode, 400);
  assert.equal(call('PUT', alt, { body: { altAccountIds: [main] } }).statusCode, 400);

  assert.equal(call('PUT', alt, { body: { mainAccountId: main } }).body.data.mainAccountId, main);
  assert.equal(call('PUT', secondAlt, { body: { mainAccountId: main } }).statusCode, 200);
  assert.deepEqual(call('GET', main).body.data, {
    mainAccountId: null, altAccountIds: [alt, secondAlt], eligibleMainAccountIds: [],
  });
  assert.equal(call('PUT', main, { body: { mainAccountId: alt } }).statusCode, 409);
  assert.equal(call('PUT', alt, { body: { mainAccountId: secondAlt } }).statusCode, 409);
  assert.equal(call('PUT', addAccount(), { body: { mainAccountId: alt } }).statusCode, 409);
});

test('unlink and replacement invalidate the previous persisted link identity', () => {
  const alt = addAccount();
  const main = addAccount();
  const newMain = addAccount();
  const call = registerRoutes();

  call('PUT', alt, { body: { mainAccountId: main } });
  const first = store.getHarvestLink(alt);
  assert.equal(first.mainAccountId, main);
  assert.ok(first.linkId);
  call('PUT', alt, { body: { mainAccountId: main } });
  assert.deepEqual(store.getHarvestLink(alt), first);

  call('PUT', alt, { body: { mainAccountId: newMain } });
  assert.deepEqual(store.getHarvestLink(main).altAccountIds, []);
  assert.notEqual(store.getHarvestLink(alt).linkId, first.linkId);
  const unlinked = call('PUT', alt, { body: { mainAccountId: null } });
  assert.equal(unlinked.body.data.mainAccountId, null);
  assert.equal(store.getHarvestLink(alt).linkId, null);
  call('PUT', alt, { body: { mainAccountId: main } });
  assert.notEqual(store.getHarvestLink(alt).linkId, first.linkId);
});

test('generic account and configuration writes cannot create or replace a link', () => {
  const first = addAccount({ gid: '101' });
  const second = addAccount({ gid: '102' });
  const third = addAccount({ gid: '103' });
  const forged = { mainAccountId: third, linkId: 'forged', harvestLinks: [] };
  store.setHarvestLink(first, second);
  const before = store.getHarvestLink(first);
  store.addOrUpdateAccount({ id: first, ...forged, name: 'Changed name' });
  store.addOrUpdateAccount({ id: third, ...forged, mainAccountId: second });
  const config = store.applyConfigSnapshot({ ...forged, automation: forged }, { accountId: first });
  const plan = store.setUserDefaultAccountPlan('alice', forged);
  assert.equal('mainAccountId' in config, false);
  assert.equal('mainAccountId' in config.automation, false);
  assert.equal('mainAccountId' in plan.config, false);
  assert.deepEqual(store.getHarvestLink(first), before);
  assert.equal(store.getHarvestLink(third).mainAccountId, null);
  const publicAccounts = store.getAccounts();
  assert.equal('harvestLinks' in publicAccounts, false);
  assert.equal('mainAccountId' in publicAccounts.accounts.find(account => account.id === first), false);
  assert.equal('linkId' in publicAccounts.accounts.find(account => account.id === first), false);
});

test('identity changes, owner transfer and deletion invalidate every affected link', () => {
  const alt = addAccount({ gid: '101', code: 'original' });
  const secondAlt = addAccount();
  const main = addAccount({ gid: '102' });
  const duplicate = addAccount({ gid: '101' });
  assert.equal(store.setHarvestLink(alt, duplicate).status, 409);
  store.setHarvestLink(alt, main);
  store.setHarvestLink(secondAlt, main);
  const link = store.getHarvestLink(alt);
  store.addOrUpdateAccount({ id: alt, name: 'new name', code: 'refresh-code' });
  assert.deepEqual(store.getHarvestLink(alt), link);
  store.addOrUpdateAccount({ id: alt, code: 'unverified-code' }, { invalidateHarvestLinkOnCodeChange: true });
  assert.equal(store.getHarvestLink(alt).mainAccountId, null);
  assert.equal(store.getHarvestLink(secondAlt).mainAccountId, main);
  store.setHarvestLink(alt, main);
  store.addOrUpdateAccount({ id: main, username: 'bob' });
  assert.equal(store.getHarvestLink(alt).mainAccountId, null);
  assert.equal(store.getHarvestLink(secondAlt).mainAccountId, null);
  store.addOrUpdateAccount({ id: main, username: 'alice' });
  assert.deepEqual(store.getHarvestLink(main).altAccountIds, []);
  store.setHarvestLink(alt, main);
  store.addOrUpdateAccount({ id: alt, gid: '303' });
  assert.equal(store.getHarvestLink(alt).mainAccountId, null);
  store.setHarvestLink(alt, main);
  store.deleteAccount(main);
  assert.equal(store.getHarvestLink(alt).mainAccountId, null);
  store.setHarvestLink(alt, secondAlt);
  store.deleteAccountsByUser('alice');
  assert.deepEqual(store.getAccounts().accounts, []);
  assert.equal(addAccount(), alt);
  assert.deepEqual(store.getHarvestLink(alt), { mainAccountId: null, altAccountIds: [], linkId: null });
});

test('a session-scoped openId refresh keeps harvest links while a real QQ change removes them', () => {
  const alt = addAccount({ gid: '101', qq: '123456', uin: '123456', openId: 'login-1' });
  const main = addAccount({ gid: '102', qq: '654321', uin: '654321' });
  store.setHarvestLink(alt, main);
  const link = store.getHarvestLink(alt);
  store.addOrUpdateAccount({ id: alt, openId: 'login-2' });
  assert.deepEqual(store.getHarvestLink(alt), link);
  store.addOrUpdateAccount({ id: alt, openId: 'login-3', name: 'renamed' });
  assert.deepEqual(store.getHarvestLink(alt), link);
  store.addOrUpdateAccount({ id: alt, gid: '201' });
  assert.equal(store.getHarvestLink(alt).mainAccountId, null);
  store.setHarvestLink(alt, main);
  store.addOrUpdateAccount({ id: alt, qq: '999999', uin: '999999' });
  assert.equal(store.getHarvestLink(alt).mainAccountId, null);
});

test('runtime link reads distinguish unavailable or malformed configuration from absence of a link', () => {
  const alt = addAccount();
  assert.equal(store.getHarvestLink(alt).mainAccountId, null);
  const saved = JSON.parse(fs.readFileSync(accountsFile, 'utf8'));
  fs.writeFileSync(accountsFile, JSON.stringify({ ...saved, accounts: [saved.accounts[0], saved.accounts[0]] }));
  assert.throws(() => store.getHarvestLink(alt), /重复的账号编号/);
  fs.writeFileSync(accountsFile, JSON.stringify({ ...saved, harvestLinks: { [alt]: 'unknown' } }));
  assert.throws(() => store.getHarvestLink(alt), /关联数据格式无效/);
  fs.writeFileSync(accountsFile, '{');
  assert.throws(() => store.getHarvestLink(alt), SyntaxError);
  fs.unlinkSync(accountsFile);
  assert.throws(() => store.getHarvestLink(alt), { code: 'ENOENT' });
});
