const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '../..');
const vue = require(path.join(root, 'web/node_modules/vue'));
const pinia = require(path.join(root, 'web/node_modules/pinia'));
const ts = require(path.join(root, 'web/node_modules/typescript'));

// 换账号后旧账号的 toggle 响应（成功或失败）回来：不写 autoBadList、结果标 stale，
// Friends.vue 据此不弹当前页 toast。
function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

function storeHarness(accountId = 'account-a') {
  const account = vue.reactive({ currentAccountId: accountId });
  const pending = [];
  const apiStub = {
    get: (url, config) => {
      const read = deferred();
      pending.push({ url, config, ...read });
      return read.promise;
    },
    post: (url, body, config) => { const d = deferred(); pending.push({ url, body, config, ...d }); return d.promise; },
  };
  const friendSource = fs.readFileSync(path.join(root, 'web/src/stores/friend.ts'), 'utf8');
  const code = ts.transpileModule(friendSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ESNext } }).outputText;
  const mod = { exports: {} };
  vm.compileFunction(code, ['require', 'module', 'exports'])(name => {
    if (name === 'pinia') return pinia;
    if (name === 'vue') return vue;
    if (name === '@/api') return { __esModule: true, default: apiStub };
    if (name === '@/stores/account') return { useAccountStore: () => account };
    throw new Error(`unexpected import ${name}`);
  }, mod, mod.exports);
  return { store: mod.exports.useFriendStore(pinia.createPinia()), account, pending };
}

test('store: 旧账号迟到成功/失败响应不污染新名单，结果标 stale', async () => {
  const h = storeHarness('account-a');
  h.store.autoBadList = [{ gid: 1 }];

  const p1 = h.store.toggleAutoBad('account-a', 777);
  h.account.currentAccountId = 'account-b'; // 请求在途时切换账号
  h.pending[0].resolve({ data: { ok: true, data: [{ gid: 777 }] } }); // 旧账号迟到成功
  const r1 = await p1;
  assert.equal(r1.stale, true, '迟到响应必须标 stale');
  assert.deepEqual(h.store.autoBadList, [{ gid: 1 }], '旧账号成功响应不得写新账号名单');

  const p2 = h.store.toggleAutoBad('account-a', 777);
  h.pending[1].resolve(Promise.reject(Object.assign(new Error('late'), { response: { data: { error: '旧账号错误' } } })));
  const r2 = await p2;
  assert.equal(r2.stale, true);
  assert.equal(r2.error, '', '迟到错误不得带到当前页');
  assert.deepEqual(h.store.autoBadList, [{ gid: 1 }]);
});

test('store: 仍是当前账号时正常写名单/返回业务错误', async () => {
  const h = storeHarness('account-a');
  const p1 = h.store.toggleAutoBad('account-a', 777);
  h.pending[0].resolve({ data: { ok: true, data: [{ gid: 777 }] } });
  assert.equal((await p1).ok, true);
  assert.deepEqual(h.store.autoBadList, [{ gid: 777 }]);

  const p2 = h.store.toggleAutoBad('account-a', 888);
  h.pending[1].resolve({ data: { ok: false, error: '设置失败：参数无效' } });
  const r2 = await p2;
  assert.equal(r2.ok, false);
  assert.equal(r2.stale, false);
  assert.equal(r2.error, '设置失败：参数无效');
});

function listReceipt(...knownFriendGids) {
  return { data: { ok: true, data: { knownFriendGids } } };
}

test('好友编号写入使旧列表失效，旧读取完成不能解除保存保护', async () => {
  const { store, pending } = storeHarness();
  const read = store.fetchKnownFriendSettings('account-a');
  const write = store.batchAddKnownFriendGids('account-a', [234]);
  assert.equal(pending.length, 2);
  assert.equal(store.knownFriendSettingsSaving, true);
  assert.equal(await store.fetchKnownFriendSettings('account-a'), false);
  assert.equal(await store.removeKnownFriendGid('account-a', 123), false);
  pending[0].resolve(listReceipt(123));
  assert.equal(await read, false);
  assert.equal(store.knownFriendSettingsSaving, true);
  assert.deepEqual([...store.knownFriendGids], []);
  const response = listReceipt(123, 234);
  response.data.addedCount = 1;
  pending[1].resolve(response);
  assert.equal((await write).addedCount, 1);
  assert.deepEqual([...store.knownFriendGids], [123, 234]);
  assert.equal(store.knownFriendListReady, true);
  assert.equal(store.knownFriendSettingsSaving, false);
  assert.equal(pending.length, 2);
});

test('好友同步在 A → B → A 后丢弃旧删除回执，未确认更新不清空名单', async () => {
  const { store, account, pending } = storeHarness();
  const old = store.removeUnsyncedKnownFriendGids('account-a', [123, 321]);
  account.currentAccountId = 'account-b';
  store.clearFriendData();
  assert.equal(store.knownFriendSettingsSaving, false);
  assert.equal(await store.removeKnownFriendGid('account-a', 123), false);
  account.currentAccountId = 'account-a';
  store.clearFriendData();
  const fresh = store.fetchKnownFriendSettings('account-a');
  pending[0].resolve(listReceipt(222));
  assert.equal((await old).ok, false);
  assert.equal(store.knownFriendSettingsLoading, true);
  assert.equal(store.knownFriendListReady, false);
  pending[1].resolve(listReceipt(555));
  assert.equal(await fresh, true);
  const uncertain = store.removeKnownFriendGid('account-a', 555);
  pending[2].resolve({ data: { ok: true } });
  assert.equal(await uncertain, false);
  assert.equal(store.knownFriendListReady, false);
  assert.deepEqual([...store.knownFriendGids], [555]);
  assert.match(store.knownFriendError, /刷新/);
  store.clearFriendData();
  assert.equal(store.knownFriendError, '');
  assert.deepEqual([...store.knownFriendGids], []);
});
