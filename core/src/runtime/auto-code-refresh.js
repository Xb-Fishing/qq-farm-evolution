const fetch = require('node-fetch');
const { createScheduler } = require('../services/scheduler');
const { getTodayKey } = require('../services/stats');
const wxLoginAdapter = require('../services/wx-login-adapter');
let defaultQqHttpApiClient = null;

function defaultGetAccountHttpApiCode(config) {
  if (!defaultQqHttpApiClient) {
    defaultQqHttpApiClient = require('../services/napcat-qq-login').createNapcatClient();
  }
  return defaultQqHttpApiClient.getHttpApiCode(config);
}

const { bindingIdentity } = require('./session-registry');

const WX_KEEPALIVE_AHEAD_MIN_MS = 35 * 60000;
const WX_KEEPALIVE_AHEAD_MAX_MS = 45 * 60000;
const WX_KEEPALIVE_MIGRATION_MIN_MS = 2000;
const WX_KEEPALIVE_MIGRATION_MAX_MS = 8000;
const WX_KEEPALIVE_RETRY_BASE_MS = 5 * 60000;
const WX_KEEPALIVE_RETRY_MAX_MS = 20 * 60000;
const WX_KEEPALIVE_TERMINAL_RECHECK_MS = 6 * 60 * 60000;

function randomDelayBetween(minMs, maxMs, random = Math.random) {
  const low = Math.max(0, Math.floor(Number(minMs) || 0));
  const high = Math.max(low, Math.floor(Number(maxMs) || low));
  return low + Math.floor(random() * (high - low + 1));
}

/**
 * 按服务端 expires_in 提前 35-45 分钟续期。旧账号没有有效期时只迁移一次；
 * 临时失败用受控退避补刷，明确失效则低频复查，避免刷新风暴。
 */
function nextCredentialKeepaliveDelayMs(account = {}, options = {}) {
  const reason = String(options.reason || 'normal');
  const random = typeof options.random === 'function' ? options.random : Math.random;
  if (reason === 'retry') {
    const failures = Math.max(1, Number(options.failureCount) || 1);
    const base = Math.min(WX_KEEPALIVE_RETRY_MAX_MS,
      WX_KEEPALIVE_RETRY_BASE_MS * (2 ** Math.min(2, failures - 1)));
    return base + randomDelayBetween(0, 60000, random);
  }
  if (reason === 'definitive') {
    return WX_KEEPALIVE_TERMINAL_RECHECK_MS + randomDelayBetween(0, 30 * 60000, random);
  }

  const now = Number(options.now) || Date.now();
  const expiresAt = Number(account && account.wxCredentialExpiresAt) || 0;
  if (expiresAt <= 0) {
    return randomDelayBetween(WX_KEEPALIVE_MIGRATION_MIN_MS, WX_KEEPALIVE_MIGRATION_MAX_MS, random);
  }
  const ahead = randomDelayBetween(WX_KEEPALIVE_AHEAD_MIN_MS, WX_KEEPALIVE_AHEAD_MAX_MS, random);
  const delay = expiresAt - now - ahead;
  return delay > 0
    ? Math.floor(delay)
    : randomDelayBetween(WX_KEEPALIVE_MIGRATION_MIN_MS, WX_KEEPALIVE_MIGRATION_MAX_MS, random);
}

function recordEvolutionIssue(type, level) {
  try {
    require('../services/evolution-issue-inbox').recordRuntimeIssue(type, level);
  } catch { /* 进化线索记录失败不能影响登录或保活 */ }
}

function createAutoCodeRefreshService(deps) {
  const {
    store,
    getAccounts,
    addOrUpdateAccount,
    resolveWorkerControls,
    log,
    addAccountLog,
  } = deps;
  // 凭据被判「明确失效」时的通知回调（微信重扫提醒）。仅在两条终态路径
  // （保活 definitive / 换 Code definitive）到达时触发；自身异常绝不影响
  // 保活节奏、错误预算或 Worker 生命周期。
  const onWxCredentialDefinitivelyInvalid = typeof deps.onWxCredentialDefinitivelyInvalid === 'function'
    ? deps.onWxCredentialDefinitivelyInvalid
    : null;
  const keepCredentialAlive = typeof deps.keepWxCredentialAlive === 'function'
    ? deps.keepWxCredentialAlive
    : wxLoginAdapter.keepWxCredentialAlive;
  const getCredentialKeepaliveDelayMs = typeof deps.getCredentialKeepaliveDelayMs === 'function'
    ? deps.getCredentialKeepaliveDelayMs
    : nextCredentialKeepaliveDelayMs;
  const getAccountHttpApiCode = typeof deps.getAccountHttpApiCode === 'function'
    ? deps.getAccountHttpApiCode
    : defaultGetAccountHttpApiCode;

  const scheduler = createScheduler('auto_code_refresh');
  // Announcements describe management setup, never a new game login.
  const enableNotices = new Map();
  function logEnableNotice(kind, accountId, message, metadata) {
    const key = `${String(accountId)}:${kind}`;
    if (enableNotices.get(key) === message) return;
    enableNotices.set(key, message);
    log('系统', message, metadata);
  }
  function clearEnableNotices(accountId) {
    enableNotices.delete(`${String(accountId)}:keepalive`);
    enableNotices.delete(`${String(accountId)}:recovery`);
  }
  const recoveryState = new Map();
  const offlineRecoveries = new Map();
  const keepaliveBindings = new Map();
  const keepaliveGeneration = new Map();
  const credentialGeneration = new Map();
  const definitiveCredentialFailures = new Map();
  const codeRefreshes = new Map();
  const qqHttpApiRefreshes = new Map();
  let nextCodeRefreshIntent = 0;
  const MAX_DAILY_RECOVERIES = 5;
  const MAX_CONSECUTIVE_FAILURES = 3;

  function getRecoveryState(accountId) {
    // Count actual attempts on the same Beijing calendar day as farm stats.
    const date = getTodayKey();
    const current = recoveryState.get(String(accountId));
    if (!current || current.date !== date) {
      const fresh = { date, attempts: 0, failures: 0 };
      recoveryState.set(String(accountId), fresh);
      return fresh;
    }
    return current;
  }

  function isRecoveryReason(reason) {
    return ['ws_400', 'kickout:', 'ws_reconnect_failed:', 'refresh_failed']
      .some(prefix => String(reason || '').includes(prefix));
  }

  function getTaskName(accountId) {
    return `refresh_${  String(accountId || '')}`;
  }

  function getKeepaliveTaskName(accountId) {
    return `wx_keepalive_${String(accountId || '')}`;
  }

  function findAccount(accountId) {
    const data = getAccounts();
    const accounts = Array.isArray(data && data.accounts) ? data.accounts : [];
    return accounts.find(acc => String(acc.id) === String(accountId));
  }

  function findWxAuthorization(accountId) {
    const account = findAccount(accountId);
    if (account?.platform !== 'wx') return null;
    return account.credentialGeneration ? account : (store.ensureAccountSessionMetadata?.(account.id) || account);
  }

  function isCurrentWxAuthorization(original, current = findAccount(original.id)) {
    return original.platform === 'wx' && current?.platform === 'wx'
      && current.username === original.username && current.wxid === original.wxid
      && current.credentialGeneration === original.credentialGeneration;
  }

  function isDefinitiveCredentialFailure(error) {
    return typeof wxLoginAdapter.isDefinitiveWxCredentialError === 'function'
      && wxLoginAdapter.isDefinitiveWxCredentialError(error && error.message ? error.message : error);
  }

  function credentialIdentity(account) {
    if (!account) return '';
    return JSON.stringify([
      String(account.refreshtoken || ''),
      String(account.loginBuffer || ''),
      Number(account.wxCredentialLastSuccessAt) || 0,
    ]);
  }

  function blockCredential(accountId) {
    // 失败前 token 可能已滚动，必须记录持久化后的身份。
    const account = findAccount(accountId);
    definitiveCredentialFailures.set(String(accountId), credentialIdentity(account));
    keepaliveBindings.delete(String(accountId));
    scheduler.clear(getKeepaliveTaskName(accountId));
    cancelRecovery(accountId);
    if (onWxCredentialDefinitivelyInvalid && account && String(account.platform || '') === 'wx') {
      // 带绑定快照（属主/wxid）异步传递，回调侧不再回头取「当前值」；
      // QQ 账号即使错误文案命中也不走微信重扫提醒。
      try {
        Promise.resolve(onWxCredentialDefinitivelyInvalid({
          accountId: String(accountId),
          owner: String(account.username || ''),
          wxid: String(account.wxid || ''),
        })).catch(() => { /* 提醒失败不影响凭据阻断本身 */ });
      } catch { /* 回调同步异常同样吞掉 */ }
    }
  }

  function isCredentialBlocked(accountId) {
    const key = String(accountId || '');
    // The reminder registry survives process updates; a rejected authorization
    // must not become usable merely because this process's Map is empty.
    if (typeof deps.needsWxRescan === 'function' && deps.needsWxRescan(key) === true) return true;
    if (!definitiveCredentialFailures.has(key)) return false;
    const account = findAccount(accountId);
    if (!account || credentialIdentity(account) === definitiveCredentialFailures.get(key)) return true;
    // 新扫码可能复用 refresh token，但 loginBuffer/成功时间已换新。
    definitiveCredentialFailures.delete(key);
    return false;
  }

  function normalizeConfig(accountId) {
    const cfg = store.getAutoCodeRefresh ? store.getAutoCodeRefresh(accountId) : null;
    return {
      enabled: cfg && cfg.enabled === true,
      intervalMinutes: Math.max(1, Math.min(1440, Number(cfg && cfg.intervalMinutes) || 60)),
    };
  }

  function getWxConfig() {
    return store.getGlobalWxConfig ? store.getGlobalWxConfig() : {};
  }

  async function requestFarmCode(account, wxConfig, guard, options = {}) {
    const wxid = String(account && account.wxid || '').trim();
    if (!wxid) throw new Error('账号缺少 wxid，无法自动刷新 Code');

    const apiKey = String(wxConfig.apiKey || '').trim();
    const appId = String(wxConfig.appId || 'wx5306c5978fdb76e4').trim();

    // 先直接用当前 loginBuffer 换短时效 Code。issueFarmCode 自己会在
    // ManualAuth rejected 时才尝试 refreshtoken 续期；不要每次启动/恢复前强制
    // 刷 loginBuffer，否则刷新端偶发 40188 会挡住仍然有效的现有凭证。
    if (account.loginBuffer) {
      const local = await wxLoginAdapter.getFarmCode(wxid, { accountId: account.id,
        ...(guard ? { guard, credentialGuard: options.credentialGuard, intentKey: options.intentKey } : {}) });
      if (local.Success && local.Data && local.Data.code) return String(local.Data.code);
      throw new Error(local.Message || '进程内获取 Code 失败');
    }

    if (apiKey) {
      const proxyApiUrl = String(wxConfig.proxyApiUrl || 'https://code.z74d.top/api').trim();
      let data;
      try {
        const target = new URL(proxyApiUrl);
        if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password || target.hash) {
          throw new Error('Invalid WeChat proxy configuration');
        }
        target.searchParams.set('api_key', apiKey);
        target.searchParams.set('action', 'jslogin');
        const response = await fetch(target.toString(), {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(110_000),
          size: 2 * 1024 * 1024,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ wxid, appid: appId }),
        });
        if (!response.ok) throw new Error('Unexpected WeChat proxy HTTP status');
        data = await response.json();
      } catch {
        throw new Error('兼容代理请求失败，请检查服务端代理配置');
      }
      if (data && data.code === 0 && data.data && data.data.code) return String(data.data.code);
      if (isDefinitiveCredentialFailure(data?.msg)) {
        throw Object.assign(new Error('微信授权已失效，请重新扫码'), { definitive: true });
      }
      throw new Error('兼容代理未返回农场 Code');
    }

    const apiBase = String(wxConfig.apiBase || 'https://code.z74d.top/api').trim();
    const response = await fetch(`${apiBase  }/Wxapp/JSLogin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ Wxid: wxid, Appid: appId }),
    });
    const data = await response.json();
    if (data && data.Success && data.Data && data.Data.code) return String(data.Data.code);
    const msg = data && data.Data && data.Data.jsapiBaseresponse && data.Data.jsapiBaseresponse.errmsg
      ? data.Data.jsapiBaseresponse.errmsg
      : data && data.Message ? data.Message : '获取 Code 失败';
    throw new Error(msg);
  }

  // Update preparation never writes a game Code or restarts the live Worker.
  // Skip proactive refresh: a usable current buffer should be tried directly.
  async function prepareRestartCode(accountId, options = {}) {
    const key = String(accountId);
    const generation = keepaliveGeneration.get(key) || 0;
    const authorizationGeneration = credentialGeneration.get(key) || 0;
    const original = findWxAuthorization(key);
    if (original?.platform !== 'wx' || isCredentialBlocked(key)
      || (store.isAccountAutoLogin && !store.isAccountAutoLogin(original))) return null;
    const credentialGuard = () => (credentialGeneration.get(key) || 0) === authorizationGeneration
      && isCurrentWxAuthorization(original);
    const guard = () => credentialGuard() && (keepaliveGeneration.get(key) || 0) === generation
      && (!store.isAccountAutoLogin || store.isAccountAutoLogin(findAccount(key)))
      && !isCredentialBlocked(key) && (!options.guard || options.guard());
    try {
      if (!guard()) return null;
      const code = await requestFarmCode(original, getWxConfig(), guard, {
        credentialGuard, intentKey: `update:${String(options.intentKey || '')}`,
      });
      if (!guard()) return null;
      return { code, generation };
    } catch (error) {
      if (guard() && isDefinitiveCredentialFailure(error)) blockCredential(key);
      return null;
    }
  }

  function isRestartGenerationCurrent(accountId, generation) {
    return findAccount(accountId)?.platform === 'wx'
      && (keepaliveGeneration.get(String(accountId)) || 0) === generation
      && !isCredentialBlocked(accountId);
  }

  function canAutoLoginAccount(account) {
    return !!account && account.autoLogin !== false
      && (!store.isAccountAutoLogin || store.isAccountAutoLogin(account));
  }

  function canRefreshAccount(account) {
    return account?.platform === 'wx' && canAutoLoginAccount(account);
  }

  function isQqHttpApiAccount(account) {
    return account?.platform === 'qq' && account.httpApiEnabled === true && canAutoLoginAccount(account)
      && require('../services/napcat-qq-login').isAccountHttpApiConfigured(account);
  }

  function findRecoveryAccount(accountId) {
    const account = findAccount(accountId);
    return isQqHttpApiAccount(account) ? account : findWxAuthorization(accountId);
  }

  function refreshBinding(account) {
    // A host handoff can rotate the session without changing the authorization.
    return JSON.stringify([bindingIdentity({ ...account, sessionGeneration: '' }),
      account.ownerId, account.userId, account.credentialGeneration,
      account.platform === 'qq' ? account.httpApiUrl : null]);
  }


  async function performQqHttpApiRefresh(initialAccount, reason, stillCurrent, options, markSaved) {
    const accountId = initialAccount.id;
    const recovery = (options.recovery || isRecoveryReason(reason)) ? getRecoveryState(accountId) : null;
    const recoveryLimit = options.recovery?.kind === 'kickout' || (!options.recovery && /^kickout(?::|$)/.test(reason))
      ? kickoutAttemptLimit(accountId)
      : MAX_DAILY_RECOVERIES;
    if (recovery && (recovery.attempts >= recoveryLimit || recovery.failures >= MAX_CONSECUTIVE_FAILURES)) {
      addAccountLog('auto_relogin_blocked', '自动重登已熔断，请检查网络或重新配置 HTTPAPI',
        initialAccount.id, initialAccount.name, { reason, ...recovery });
      return false;
    }
    if (recovery) recovery.attempts += 1;
    try {
      const account = findAccount(accountId);
      if (!stillCurrent() || !isQqHttpApiAccount(account) || isCredentialBlocked(accountId)) return false;
      const code = await getAccountHttpApiCode({ id: account.id, httpApiEnabled: true, httpApiUrl: account.httpApiUrl });
      if (!stillCurrent()) return false;
      if (typeof options.confirmConnection === 'function') {
        const current = await options.confirmConnection();
        if (!stillCurrent()) return false;
        if (current?.state !== 'offline') {
          const connected = current?.connected === true;
          if (current?.state === 'restored' && connected && current.businessReady === true) {
            return { ok: true, mode: 'existing_connection', connected: true, businessReady: true };
          }
          return { ok: false, recoveryPending: true, connected };
        }
      }
      const previousCode = String(account.code || '');
      addOrUpdateAccount({ id: account.id, code });
      markSaved(code);
      const persistedAccount = findAccount(accountId);
      if (!persistedAccount || persistedAccount.code !== code || !stillCurrent()) return false;
      if (previousCode !== String(code)) {
        try {
          require('../services/daily-events').recordAutomationEvent(account.id, 'login',
            '已通过账号 HTTPAPI 更新 Code；账号恢复结果请查看运行日志');
        } catch { /* 观测失败不影响取码与恢复 */ }
      }
      const controls = typeof resolveWorkerControls === 'function' ? (resolveWorkerControls() || {}) : {};
      if (typeof controls.restartWorker !== 'function') throw new Error('账号启动服务不可用');
      const started = await controls.restartWorker(persistedAccount, {
        isCurrent: stillCurrent,
        preserveRecovery: true,
        ...(options.recovery && { onWorkerRegistered: worker => { options.recovery.worker = worker; } }),
      });
      if (started === false) throw new Error('账号启动被拒绝');
      if (!stillCurrent()) return false;
      addAccountLog('auto_code_refresh', `HTTPAPI 自动取码成功，已提交账号启动: ${account.name}`,
        account.id, account.name, { reason });
      log('系统', `HTTPAPI 自动取码成功: ${account.name}`, {
        accountId: String(account.id),
        accountName: account.name,
      });
      if (recovery && !options.recovery) recovery.failures = 0;
      return true;
    } catch {
      if (!stillCurrent()) return false;
      if (recovery) recovery.failures += 1;
      recordEvolutionIssue('code_refresh_failed', 'error');
      addAccountLog('auto_code_refresh_failed', 'HTTPAPI 自动取码失败，请检查取码服务和账号状态',
        initialAccount.id, initialAccount.name, { reason });
      log('错误', `HTTPAPI 自动取码失败: ${initialAccount.name}`, {
        accountId: String(initialAccount.id),
        accountName: initialAccount.name,
      });
      return false;
    }
  }

  async function refreshQqHttpApiAccountCode(accountId, reason, options) {
    const key = String(accountId);
    const account = findAccount(key);
    if (!isQqHttpApiAccount(account) || options.isCurrent?.() === false) return false;
    const generation = keepaliveGeneration.get(key) || 0;
    const binding = refreshBinding(account);
    let expected = account.code;
    let saved = false;
    const session = account.sessionGeneration;
    const stillCurrent = () => {
      const current = findAccount(key);
      return (keepaliveGeneration.get(key) || 0) === generation
        && isQqHttpApiAccount(current) && current.code === expected
        && (saved || current.sessionGeneration === session)
        && refreshBinding(current) === binding
        && (saved ? (options.isLoginCurrent || options.isCurrent)?.() : options.isCurrent?.()) !== false
        && !isCredentialBlocked(key);
    };
    const existing = qqHttpApiRefreshes.get(key);
    if (existing && existing.binding === binding && existing.stillCurrent()) {
      if (options.recovery && existing.recovery !== options.recovery) return false;
      return existing.task;
    }
    const task = performQqHttpApiRefresh(account, reason, stillCurrent, options, code => {
      expected = code;
      saved = true;
    });
    const entry = { binding, task, recovery: options.recovery, stillCurrent };
    qqHttpApiRefreshes.set(key, entry);
    try {
      return await task;
    } finally {
      if (qqHttpApiRefreshes.get(key) === entry) qqHttpApiRefreshes.delete(key);
    }
  }

  async function refreshAccountCode(accountId, reason = 'timer', options = {}) {
    const key = String(accountId);
    const account = findWxAuthorization(key);
    if (!canRefreshAccount(account) || options.isCurrent?.() === false) {
      const qqAccount = findAccount(key);
      return isQqHttpApiAccount(qqAccount) ? refreshQqHttpApiAccountCode(key, reason, options) : false;
    }
    // 收到登录失效时的首次换码也受断线自动恢复开关控制。
    if (reason === 'ws_400' && (!normalizeConfig(key).enabled || !String(account.wxid || '').trim())) return false;
    const generation = keepaliveGeneration.get(key) || 0;
    const binding = refreshBinding(account);
    const session = account.sessionGeneration;
    let handedOff = false;
    const stillCurrent = () => {
      const current = findAccount(key);
      return (keepaliveGeneration.get(key) || 0) === generation && canRefreshAccount(current)
        && (reason !== 'ws_400' || normalizeConfig(key).enabled)
        && (handedOff || (current.sessionGeneration === session && current.uin === account.uin && current.openId === account.openId))
        && refreshBinding(current) === binding && options.isCurrent?.() !== false;
    };
    const existing = codeRefreshes.get(key);
    const confirmConnection = typeof options.confirmConnection === 'function';
    if (existing && existing.generation === generation && existing.binding === binding
      && existing.stillCurrent()) {
      if (options.recovery && existing.recovery !== options.recovery) return false;
      if (confirmConnection && !existing.confirmConnection) return { ok: false, recoveryPending: true };
      const result = await existing.task;
      return confirmConnection ? result : result === true || result?.ok === true;
    }
    const intentKey = `refresh:${++nextCodeRefreshIntent}`;
    const task = performCodeRefresh(account, reason, stillCurrent, intentKey, options, () => { handedOff = true; });
    const entry = { generation, binding, task, confirmConnection, recovery: options.recovery, stillCurrent };
    codeRefreshes.set(key, entry);
    try {
      return await task;
    } finally {
      if (codeRefreshes.get(key) === entry) codeRefreshes.delete(key);
    }
  }

  async function performCodeRefresh(initialAccount, reason, stillCurrent, intentKey, options, handOff) {
    let account = initialAccount;
    const accountId = account.id;
    // A rotation may already have consumed the previous long credential when
    // a stop or a settings change cancels the game login.
    const credentialGuard = () => isCurrentWxAuthorization(initialAccount);
    const startup = reason === 'startup';
    const verifiedRelogin = !startup && typeof options.isCurrent === 'function';
    const controls = typeof resolveWorkerControls === 'function' ? (resolveWorkerControls() || {}) : {};
    // Only an absent or positively offline local host permits a new login.
    // Check again after the exchange: the resident connection can recover
    // while the credential service is busy.
    async function inspectHost() {
      const adoption = await controls.tryAdoptAccountSession(account, {
        isCurrent: stillCurrent, ...(verifiedRelogin ? { connectedOnly: true } : {}),
      });
      if (!stillCurrent()) return false;
      if (verifiedRelogin && adoption.state === 'adopted') {
        const connected = adoption.facts?.game?.connected === true && adoption.facts.game.terminal !== true;
        if (connected && adoption.facts?.business?.ready === true) {
          return { ok: true, mode: 'existing_connection', connected: true, businessReady: true };
        }
        return { ok: false, recoveryPending: true, connected };
      }
      if (adoption.state === 'adopted'
        && (!account.credentialGeneration || adoption.facts?.game?.loginCredentialGeneration === account.credentialGeneration)) return true;
      if (!['adopted', 'absent'].includes(adoption.state)
        && !(verifiedRelogin && adoption.state === 'offline')) {
        return verifiedRelogin || startup ? { ok: false, recoveryPending: true, connected: adoption.facts?.game?.connected === true } : false;
      }
      return null;
    }
    if (typeof controls.tryAdoptAccountSession === 'function') {
      const existing = await inspectHost();
      if (existing !== null) return existing;
    }
    if (!stillCurrent() || isCredentialBlocked(accountId)) return false;

    const recovery = (options.recovery || isRecoveryReason(reason)) ? getRecoveryState(accountId) : null;
    const recoveryLimit = options.recovery?.kind === 'kickout' || (!options.recovery && /^kickout(?::|$)/.test(reason))
      ? kickoutAttemptLimit(accountId)
      : MAX_DAILY_RECOVERIES;
    if (recovery && (recovery.attempts >= recoveryLimit
      || recovery.failures >= MAX_CONSECUTIVE_FAILURES)) {
      addAccountLog('auto_relogin_blocked', '自动重登已熔断，请检查网络或重新扫码',
        account.id, account.name, { reason, ...recovery });
      return false;
    }
    if (recovery) recovery.attempts += 1;

    const wxConfig = getWxConfig();
    if (wxConfig.enabled === false && !account.loginBuffer) {
      log('系统', '自动刷新 Code 跳过: 微信登录未启用', {
        accountId: String(accountId),
        accountName: account.name,
      });
      return false;
    }

    try {
      // Bot 停止超过一个凭据周期后，不能先拿已经过期的 loginBuffer 去启动
      // Worker。先滚动仍可续期的长凭据；明确撤销的授权仍必须重新授权。
      const expiresAt = Number(account.wxCredentialExpiresAt) || 0;
      const credentialNearExpiry = expiresAt <= 0 || expiresAt <= Date.now() + WX_KEEPALIVE_AHEAD_MAX_MS;
      if (credentialNearExpiry && account.loginBuffer && account.refreshtoken) {
        const keptAlive = await keepCredentialAlive(account, { shouldStart: stillCurrent });
        if (!stillCurrent() || keptAlive?.superseded) return false;
        if (keptAlive && !keptAlive.Success
          && (keptAlive.definitive === true || isDefinitiveCredentialFailure(keptAlive.Message))) {
          const error = new Error(keptAlive.Message || '微信授权已失效，请重新扫码');
          error.definitive = true;
          throw error;
        }
        if (keptAlive?.Success) account = findAccount(accountId);
      }
      if (!stillCurrent()) return false;
      const code = await requestFarmCode(account, wxConfig, stillCurrent, { credentialGuard, intentKey });
      if (!stillCurrent()) return false;
      if ((options.recovery || startup || reason === 'manual_start') && typeof controls.tryAdoptAccountSession === 'function') {
        const restored = await inspectHost();
        if (restored !== null) return restored;
        if (!stillCurrent()) return false;
      }
      if (typeof options.confirmConnection === 'function') {
        const current = await options.confirmConnection();
        if (!stillCurrent()) return false;
        if (current?.state !== 'offline') {
          const connected = current?.connected === true;
          if (current?.state === 'restored' && connected && current.businessReady === true) {
            return { ok: true, mode: 'existing_connection', connected: true, businessReady: true };
          }
          return { ok: false, recoveryPending: true, connected };
        }
      }
      // 只写本轮生成的 Code；断线保活可能刚刚滚动过 loginBuffer/token，
      // 不能用函数开头读取的旧 account 快照把新长凭据覆盖回去。
      const previousCode = String(account.code || '');
      addOrUpdateAccount({ id: account.id, code });
      const persistedAccount = findAccount(accountId);
      if (persistedAccount?.code !== code || !credentialGuard()) return false;
      if (persistedAccount && persistedAccount.code === code && previousCode !== String(code)) {
        try {
          require('../services/daily-events').recordAutomationEvent(account.id, 'login',
            '已更新农场 Code；账号恢复结果请查看运行日志');
        } catch { /* Observability must not affect credential renewal or recovery. */ }
      }

      if (typeof controls.restartWorker === 'function') {
        // Only this restart may replace the physical session. Before dispatch a
        // changed source session invalidates the exchange and the pending code.
        handOff();
        const isCurrent = options.isLoginCurrent
          ? () => credentialGuard() && options.isLoginCurrent()
          : stillCurrent;
        const started = await controls.restartWorker(persistedAccount, { isCurrent, preserveRecovery: true,
          ...(options.recovery && { onWorkerRegistered: worker => { options.recovery.worker = worker; } }) });
        if (options.recovery && !stillCurrent()) return false;
        if (!credentialGuard()) return false;
        if (started === false) throw new Error('账号启动被拒绝');
      }
      if (options.isLoginCurrent?.() === false || !credentialGuard()) return false;

      addAccountLog('auto_code_refresh', `自动刷新 Code 成功，已提交账号启动: ${  account.name}`,
        account.id, account.name, { reason });
      log('系统', `自动刷新 Code 成功: ${  account.name}`, {
        accountId: String(account.id),
        accountName: account.name,
      });
      if (recovery && !options.recovery) recovery.failures = 0;
      definitiveCredentialFailures.delete(String(accountId));
      return true;
    } catch (err) {
      if (!stillCurrent()) return false;
      if (recovery) recovery.failures += 1;
      if (err.definitive === true || isDefinitiveCredentialFailure(err)) {
        blockCredential(accountId);
        addAccountLog('auto_relogin_blocked', '微信授权已明确失效，请重新扫码后再继续自动登录',
          account.id, account.name, { reason });
      }
      recordEvolutionIssue('code_refresh_failed', 'error');
      addAccountLog('auto_code_refresh_failed', `自动刷新 Code 失败: ${  err.message}`,
        account.id, account.name, { reason });
      log('错误', `自动刷新 Code 失败: ${  account.name  } - ${  err.message}`, {
        accountId: String(account.id),
        accountName: account.name,
      });
      return false;
    }
  }

  /**
   * 持续滚动微信长凭据；只更新 loginBuffer/token，不申请游戏 Code、不启动 Worker。
   * mode 仅用于日志区分在线和断线等待；两种状态都按持久化的服务端有效期续期。
   */
  function armCredentialKeepalive(accountId, generation, mode = 'online') {
    const accountKey = String(accountId || '');
    const taskName = getKeepaliveTaskName(accountId);
    scheduler.clear(taskName);

    const account = findWxAuthorization(accountId);
    if (!canRefreshAccount(account) || !account.wxid || !account.loginBuffer || !account.refreshtoken) return false;
    if (isCredentialBlocked(accountId)) return false;

    const currentKeepaliveAccount = () => {
      if (keepaliveGeneration.get(accountKey) !== generation) return null;
      const current = findAccount(accountId);
      if (!canRefreshAccount(current) || !isCurrentWxAuthorization(account, current) || !current.loginBuffer || !current.refreshtoken
        || isCredentialBlocked(accountId)) return null;
      return current;
    };

    let consecutiveFailures = 0;
    const scheduleNextKeepalive = (reason = 'normal') => {
      const scheduledAccount = currentKeepaliveAccount();
      if (!scheduledAccount) return;
      const delayMs = getCredentialKeepaliveDelayMs(scheduledAccount, {
        reason,
        failureCount: consecutiveFailures,
        now: Date.now(),
      });
      scheduler.setTimeoutTask(taskName, delayMs, async () => {
        const latest = currentKeepaliveAccount();
        if (!latest) return;
        let nextReason = 'normal';
        try {
          const result = await keepCredentialAlive(latest, { shouldStart: () => !!currentKeepaliveAccount() });
          if (result?.superseded || !currentKeepaliveAccount()) return;
          if (!result.Success) {
            consecutiveFailures += 1;
            nextReason = result.definitive === true || isDefinitiveCredentialFailure(result.Message)
              ? 'definitive' : 'retry';
            if (nextReason === 'definitive') blockCredential(accountId);
            recordEvolutionIssue('credential_keepalive_failed', 'warn');
            const stateLabel = mode === 'offline' ? '断线等待期间' : '当前游戏连接不重启';
            log('错误', `微信凭证保活失败（${stateLabel}）: ${latest.name} - ${result.Message || '未知错误'}`, {
              accountId: accountKey, accountName: latest.name,
            });
          } else {
            consecutiveFailures = 0;
          }
        } catch (error) {
          if (!currentKeepaliveAccount()) return;
          consecutiveFailures += 1;
          nextReason = isDefinitiveCredentialFailure(error) ? 'definitive' : 'retry';
          if (nextReason === 'definitive') blockCredential(accountId);
          recordEvolutionIssue('credential_keepalive_failed', 'warn');
          const failureLabel = nextReason === 'definitive' ? '等待重新授权' : '将受控重试';
          log('错误', `微信凭证保活异常（${failureLabel}）: ${latest.name}`, {
            accountId: accountKey, accountName: latest.name,
          });
        } finally {
          // 明确失效（如 40188 invalid scope）只能由重新扫码恢复，停止定时器，
          // 避免每隔数小时重复请求同一份已终止授权。重新扫码后 scheduleAccount
          // 会用新凭据重新挂载保活。
          if (nextReason !== 'definitive') scheduleNextKeepalive(nextReason);
        }
      });
    };

    scheduleNextKeepalive();
    const modeLabel = mode === 'offline' ? '断线等待保活' : '在线保活';
    logEnableNotice('keepalive', accountKey, `微信登录凭据${modeLabel}已启用: ${account.name}，按有效期提前 35-45 分钟续期（不换游戏 Code）`, {
      accountId: accountKey, accountName: account.name, mode,
    });
    return true;
  }

  function ensureCredentialKeepalive(accountId, mode = 'online') {
    const key = String(accountId);
    const account = findWxAuthorization(key);
    if (!canRefreshAccount(account) || !account.wxid || !account.loginBuffer || !account.refreshtoken
      || isCredentialBlocked(key)) return;
    const binding = refreshBinding(account);
    if (keepaliveBindings.get(key) === binding) return;
    const generation = (keepaliveGeneration.get(key) || 0) + 1;
    keepaliveGeneration.set(key, generation);
    if (armCredentialKeepalive(key, generation, mode)) keepaliveBindings.set(key, binding);
    else keepaliveBindings.delete(key);
  }

  function updateAccountSettings(accountId) {
    const key = String(accountId);
    const task = offlineRecoveries.get(key);
    const cfg = normalizeConfig(key);
    if (task) {
      if (!isRecoveryCurrent(task)) cancelRecovery(key);
      else if (task.state === 'waiting') armRecovery(task);
    }
    const account = findAccount(key);
    if (isQqHttpApiAccount(account)) {
      logEnableNotice('recovery', key, `HTTPAPI 断线自动取码已启用: ${account.name}，掉线或 Code 失效时会自动取码并启动`, {
        accountId: key, accountName: account.name,
      });
      return;
    }
    if (!cfg.enabled) enableNotices.delete(`${key}:recovery`);
    else if (canRefreshAccount(account) && account.wxid && !isCredentialBlocked(key)) {
      logEnableNotice('recovery', key, `断线自动恢复已启用: ${account.name}，失败后约 ${cfg.intervalMinutes} 分钟重试`, {
        accountId: key, accountName: account.name,
      });
    }
  }

  function workerStarted(accountId, { preserveRecovery = false } = {}) {
    if (!preserveRecovery) cancelRecovery(accountId);
    ensureCredentialKeepalive(accountId);
    updateAccountSettings(accountId);
  }

  function scheduleAccount(accountId) {
    stopAccount(accountId, { resetNotices: false });
    workerStarted(accountId);
  }

  function rescheduleAll(isStopped) {
    const accounts = getAccounts()?.accounts || [];
    for (const account of accounts) {
      if (isStopped?.(account)) continue;
      ensureCredentialKeepalive(account.id, offlineRecoveries.has(String(account.id)) ? 'offline' : 'online');
      updateAccountSettings(account.id);
    }
  }

  function cancelRecovery(accountId) {
    const key = String(accountId);
    offlineRecoveries.delete(key);
    scheduler.clear(`relogin_${key}`);
  }

  function stopAccount(accountId, { resetNotices = true } = {}) {
    if (resetNotices) clearEnableNotices(accountId);
    const accountKey = String(accountId || '');
    keepaliveGeneration.set(accountKey, (keepaliveGeneration.get(accountKey) || 0) + 1);
    keepaliveBindings.delete(accountKey);
    scheduler.clear(getTaskName(accountId));
    scheduler.clear(getKeepaliveTaskName(accountId));
    cancelRecovery(accountKey);
  }

  function invalidateCredentialTasks(accountId) {
    const key = String(accountId);
    credentialGeneration.set(key, (credentialGeneration.get(key) || 0) + 1);
    stopAccount(key);
  }

  // ── 被踢下线后的接管监控 ──
  // 协议上无法被动感知"另一端已退出"，只能定时重登试探。
  // 退避递增：5min → 30min → 1h → 3h → 3h…（同一天内累计，防反复顶号拉锯）
  const KICKOUT_BACKOFF_STEPS_MS = [
    5 * 60000,
    30 * 60000,
    60 * 60000,
    3 * 60 * 60000,
  ];

  function kickoutBackoffMs(attemptIndex) {
    const idx = Math.max(0, Number(attemptIndex) || 0);
    const step = Math.min(idx, KICKOUT_BACKOFF_STEPS_MS.length - 1);
    return KICKOUT_BACKOFF_STEPS_MS[step];
  }

  /** 自定义重登延迟是否生效：设置了延迟且在有效期内（有效期留空 = 一直生效直到手动清除） */
  function isKickoutOverrideActive(cfg, now = Date.now()) {
    const delayMinutes = Number(cfg && cfg.delayMinutes) || 0;
    if (delayMinutes <= 0) return false;
    const validUntilRaw = String(cfg && cfg.validUntil || '').trim();
    if (!validUntilRaw) return true;
    const validUntilTs = Date.parse(validUntilRaw);
    return Number.isFinite(validUntilTs) && validUntilTs > now;
  }

  /**
   * 计算被踢后重登延迟：自定义生效时用自定义值，否则默认递增退避。
   * @param {{ delayMinutes?: number, validUntil?: string }} cfg
   * @param {number} attemptIndex 已发生的接管次数
   * @param {number} now 当前时间戳（便于测试注入）
   */
  function resolveKickoutDelayMs(cfg, attemptIndex, now = Date.now()) {
    return isKickoutOverrideActive(cfg, now)
      ? Number(cfg.delayMinutes) * 60000
      : kickoutBackoffMs(attemptIndex);
  }

  /** 每日自动接管次数上限：账号自定义了正数则用自定义值，否则用默认 5 次 */
  function kickoutAttemptLimit(accountId) {
    let cfg = null;
    try { cfg = typeof store.getKickoutRelogin === 'function' ? store.getKickoutRelogin(accountId) : null; } catch { cfg = null; }
    const custom = Number.parseInt(String(cfg && cfg.maxAttempts), 10);
    return Number.isFinite(custom) && custom > 0 ? Math.min(custom, 50) : MAX_DAILY_RECOVERIES;
  }

  function formatBackoff(ms) {
    if (ms < 60000) return `${Math.ceil(ms / 1000)} 秒`;
    const min = Math.round(ms / 60000);
    return min >= 60 ? `${Math.round((min / 60) * 10) / 10} 小时` : `${min} 分钟`;
  }

  function recoveryAllowed(account, singleAttempt) {
    if (isQqHttpApiAccount(account)) return !isCredentialBlocked(account.id);
    return canRefreshAccount(account) && !!String(account.wxid || '').trim()
      && (singleAttempt ? !account.loginBuffer && getWxConfig().enabled !== false : !!account.loginBuffer)
      && normalizeConfig(account.id).enabled && !isCredentialBlocked(account.id);
  }

  function isRecoveryCurrent(task) {
    const account = findAccount(task.key);
    return offlineRecoveries.get(task.key) === task && recoveryAllowed(account, task.singleAttempt)
      && task.sessionGeneration === account.sessionGeneration
      && refreshBinding(account) === task.binding && !task.isOnline?.();
  }

  function sessionReplaced(id, previous, next) {
    const task = offlineRecoveries.get(String(id));
    if (task && task.sessionGeneration === previous) task.sessionGeneration = next;
  }

  function armRecovery(task) {
    const account = findAccount(task.key);
    if (!isRecoveryCurrent(task)) return false;
    const recovery = getRecoveryState(task.key);
    const kickout = task.kind === 'kickout';
    const limit = kickout ? kickoutAttemptLimit(task.key) : MAX_DAILY_RECOVERIES;
    if (recovery.attempts >= limit || recovery.failures >= MAX_CONSECUTIVE_FAILURES) {
      addAccountLog('auto_relogin_blocked', '自动重登次数已达上限，请检查网络或重新扫码',
        account.id, account.name, { reason: task.reason, ...recovery });
      cancelRecovery(task.key);
      return false;
    }

    const kickCfg = kickout ? store.getKickoutRelogin?.(task.key) : null;
    const interval = isQqHttpApiAccount(account) ? 1 : normalizeConfig(task.key).intervalMinutes;
    const timing = JSON.stringify([task.immediate, kickout ? kickCfg : interval, recovery.attempts]);
    if (task.state === 'waiting' && task.timing === timing) return true;
    const now = Date.now();
    // A new attempt always waits the entire interval. Only edits to an
    // existing wait reuse its original start, even across slow store reads.
    if (task.state !== 'waiting') task.waitSince = now;
    task.timing = timing;
    // A scan already exchanged successfully. Recheck a refused local handoff
    // once after shutdown settles. Later failures use the configured interval
    // and the same host checks and login budget as an ordinary recovery.
    const delay = task.immediate ? 0 : task.firstHandoffCheck ? 5000 : kickout
      ? resolveKickoutDelayMs(kickCfg, recovery.attempts, now)
      : interval * 60000;
    const nextAt = Math.max(now, task.waitSince + delay);
    task.state = 'waiting';
    task.nextAt = nextAt;
    scheduler.setTimeoutTask(`relogin_${task.key}`, nextAt - now, async () => {
      if (offlineRecoveries.get(task.key) !== task) return;
      if (!isRecoveryCurrent(task)) { cancelRecovery(task.key); return; }
      task.state = 'retrying';
      task.nextAt = null;
      task.immediate = false;
      task.firstHandoffCheck = false;
      let ok;
      const daily = getRecoveryState(task.key);
      const attemptsBefore = daily.attempts;
      try {
        ok = await refreshAccountCode(task.key, task.reason, { recovery: task, isCurrent: () => isRecoveryCurrent(task) });
      } catch { ok = false; }
      if (offlineRecoveries.get(task.key) !== task || task.state !== 'retrying') return;
      if (!isRecoveryCurrent(task) || ok?.ok === true) { cancelRecovery(task.key); return; }
      if (ok === true && task.worker) return;
      if (ok === true) { cancelRecovery(task.key); return; }
      // An uncertain local probe does not use the game login budget. Keep a
      // separate bound so a missing host or control channel cannot loop forever.
      if (task.singleAttempt) { cancelRecovery(task.key); return; }
      if (ok?.recoveryPending || daily.attempts === attemptsBefore) {
        task.unverified = (task.unverified || 0) + 1;
        if (task.unverified >= MAX_CONSECUTIVE_FAILURES) {
          addAccountLog('auto_relogin_blocked', '原连接状态持续无法确认，已停止自动重登，请在账号管理中核对',
            account.id, account.name);
          cancelRecovery(task.key);
          return;
        }
      } else task.unverified = 0;
      task.worker = null;
      armRecovery(task);
    });

    const delayDesc = formatBackoff(delay);
    if (kickout) {
      addAccountLog('kickout_relogin_scheduled', `被踢下线，${delayDesc}后自动尝试接管（今日第 ${recovery.attempts + 1} 次）`,
        account.id, account.name, { reason: task.reason, sessionMs: task.sessionMs, delayMs: delay });
    }
    log('系统', `账号 ${account.name} 将在 ${delayDesc}后自动刷新凭证并重登`, {
      accountId: task.key, accountName: account.name, reason: task.reason,
    });
    return true;
  }

  function queueRecovery(accountId, kind, reason, { sessionMs = 0, immediate = false, isOnline } = {}) {
    const key = String(accountId);
    const account = findRecoveryAccount(key);
    // Bufferless compatibility accounts previously had one immediate 400
    // exchange only. They do not qualify for a scheduled retry or takeover.
    const singleAttempt = !isQqHttpApiAccount(account) && reason === 'ws_400' && immediate && !account?.loginBuffer;
    if (!recoveryAllowed(account, singleAttempt)) return false;
    const current = offlineRecoveries.get(key);
    if (current && isRecoveryCurrent(current)) return true;
    const task = { key, kind, reason, sessionMs, binding: refreshBinding(account), immediate, isOnline,
      firstHandoffCheck: kind === 'disconnect' && /^refresh_failed:rescan:(?:start_refused|restart_refused|start_failed)$/.test(reason),
      singleAttempt, sessionGeneration: account.sessionGeneration };
    offlineRecoveries.set(key, task);
    ensureCredentialKeepalive(key, 'offline');
    return armRecovery(task);
  }

  function scheduleKickoutRelogin(accountId, reason = 'kickout', sessionMs = 0) {
    return queueRecovery(accountId, 'kickout', reason, { sessionMs });
  }

  function scheduleRelogin(accountId, reason = 'offline') {
    return queueRecovery(accountId, 'disconnect', reason);
  }

  function workerConnected(accountId, worker) {
    const key = String(accountId);
    const task = offlineRecoveries.get(key);
    const current = findAccount(key);
    if (!current || (current.credentialGeneration || '') !== (worker.credentialGeneration || '')) return;
    if (recoveryState.has(key)) getRecoveryState(key).failures = 0;
    if (task && refreshBinding(current) === task.binding && (!task.worker || task.worker === worker)) cancelRecovery(key);
  }

  function workerFailed(accountId, worker, kind, reason, sessionMs) {
    const key = String(accountId);
    const task = offlineRecoveries.get(key);
    if (!task || task.state !== 'retrying' || task.worker !== worker || !isRecoveryCurrent(task)) return false;
    if (task.singleAttempt) { cancelRecovery(key); return true; }
    task.worker = null;
    if (kind === 'kickout') {
      task.kind = kind;
      task.reason = reason;
      task.sessionMs = sessionMs;
    }
    getRecoveryState(key).failures += 1;
    armRecovery(task);
    return true;
  }

  function getRecovery(accountId) {
    const task = offlineRecoveries.get(String(accountId));
    if (!task || !isRecoveryCurrent(task)) return null;
    return { state: task.state, nextAt: task.nextAt, kind: task.kind };
  }

  return {
    invalidateCredentialTasks,
    prepareRestartCode,
    isRestartGenerationCurrent,
    refreshAccountCode,
    isCredentialBlocked,
    scheduleAccount,
    updateAccountSettings,
    workerStarted,
    workerConnected,
    workerFailed,
    sessionReplaced,
    getRecovery,
    cancelRecovery,
    hasCodeRefresh: id => codeRefreshes.has(String(id)) || qqHttpApiRefreshes.has(String(id)),
    scheduleInvalidCodeRecovery: (id, isOnline) => queueRecovery(id, 'disconnect', 'ws_400', { immediate: true, isOnline }),
    rescheduleAll,
    stopAccount,
    scheduleRelogin,
    scheduleKickoutRelogin,
    isKickoutOverrideActive,
    resolveKickoutDelayMs,
    kickoutAttemptLimit,
  };
}

module.exports = {
  createAutoCodeRefreshService,
  nextCredentialKeepaliveDelayMs,
  WX_KEEPALIVE_AHEAD_MIN_MS,
  WX_KEEPALIVE_AHEAD_MAX_MS,
  WX_KEEPALIVE_MIGRATION_MIN_MS,
  WX_KEEPALIVE_MIGRATION_MAX_MS,
  WX_KEEPALIVE_RETRY_BASE_MS,
  WX_KEEPALIVE_RETRY_MAX_MS,
  WX_KEEPALIVE_TERMINAL_RECHECK_MS,
};
