const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const web = createRequire(path.resolve(__dirname, '../../web/package.json'));
const ts = web('typescript');
const { ref, computed } = web('vue');
const axios = web('axios');
const source = fs.readFileSync(path.resolve(__dirname, '../../web/src/api/index.ts'), 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function fixture() {
  const token = ref('first');
  const user = ref('first');
  const account = ref('game-A');
  const session = computed(() => user.value ? Symbol('test panel session') : undefined);
  const storage = new Map([['admin_token', 'first']]);
  const warnings = [];
  const location = { pathname: '/shop', search: '?tab=seed', href: '' };
  const deps = {
    '@vueuse/core': { useStorage: key => key === 'admin_token' ? token : account },
    'axios': { __esModule: true, default: axios },
    '@/stores/toast': { useToastStore: () => ({ error() {}, warning: message => warnings.push(message) }) },
    '@/utils/daily-feedback': { currentFeedbackTrace: () => '', recordClientFailure() {} },
    '@/utils/request-diagnostics': { requestOperation: () => 'shop_query' },
    '@/utils/safe-redirect': { resolveSafeRedirect: url => url },
  };
  const mod = { exports: {} };
  vm.runInNewContext(compiled, {
    module: mod, exports: mod.exports, window: { location },
    localStorage: { getItem: key => storage.get(key) || null },
    require: name => { if (!deps[name]) throw new Error('Unexpected dependency'); return deps[name]; },
  });
  return { api: mod.exports.default, token, user, account, storage, warnings, location,
    bind: () => mod.exports.bindPanelSession?.(value => value === user.value ? session.value : undefined),
  };
}

// The panel must handle real expiry even before login state finishes initializing.
for (const phase of ['startup', 'bind-during-request', 'ready']) {
  const cases = ['expired', 'game-switch', 'changed', 'storage-first', 'deleted', 'logout', 'upstream', 'login-page', 'forbidden'];
  if (phase !== 'startup') cases.push('user-first', 'api-stale');
  if (phase === 'ready') cases.push('logout-restore', 'switch-restore', 'stale-at-dispatch');
  for (const mode of cases) {
    test(`面板授权回执仅处理原会话真实失效（${phase}, ${mode}）`, async () => {
      const f = fixture();
      if (phase === 'ready') f.bind();
      if (mode === 'login-page') f.location.pathname = '/login';
      if (mode === 'stale-at-dispatch') f.storage.set('admin_token', 'second');
      let previous;
      f.api.defaults.adapter = async config => {
        if (phase === 'bind-during-request') f.bind();
        if (mode === 'game-switch') f.account.value = 'game-B';
        if (mode === 'changed') f.token.value = 'second';
        if (['storage-first', 'api-stale'].includes(mode)) f.storage.set('admin_token', 'second');
        if (mode === 'deleted') f.storage.delete('admin_token');
        if (['user-first', 'api-stale'].includes(mode)) f.user.value = 'second';
        if (mode === 'logout-restore' || mode === 'switch-restore') {
          f.user.value = mode === 'logout-restore' ? '' : 'second';
          f.user.value = 'first';
        }
        if (mode === 'stale-at-dispatch') f.storage.set('admin_token', 'first');
        previous = f.token.value;
        const response = { status: mode === 'forbidden' ? 403 : 401,
          data: { code: mode === 'upstream' ? 'UPSTREAM_ERROR' : 'ADMIN_SESSION_INVALID' } };
        throw Object.assign(new Error('synthetic denial'), { config, response });
      };
      const url = mode === 'logout' ? '/api/logout' : '/api/shop/seed';
      await assert.rejects(f.api.get(url, { errorFeedback: 'consumer' }), /synthetic denial/);
      const expired = mode === 'expired' || mode === 'game-switch';
      assert.equal(f.token.value, expired ? '' : previous);
      assert.equal(f.warnings.length, expired ? 1 : 0);
      assert.equal(f.location.href, expired ? '/login?redirect=%2Fshop%3Ftab%3Dseed' : '');
    });
  }
}
