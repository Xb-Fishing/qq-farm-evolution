const { getAuthorizedAccountId, requireConnectedAccount } = require('./admin-activity-route-helpers');
const { ranchDay } = require('../services/ranch-model');
const RANCH_VIEWS = ['shine', 'album', 'animals', 'overview', 'shop', 'market', 'tasks', 'mallGift'];
const RANCH_SHOPS = ['5', '6'];
const PASTURE_VIEWS = new Set(['animals', 'overview', 'shine']);
// 这些失败发生在发送前的本地闸门（农场收获优先、请求预算、场景占用/恢复中），
// 没有上游读。面板按 5s 重试时若复用 60s 片段缓存，会一直返回同一条错误，
// 牧场页表现为"不能用"——因此它们只返回本次结果，不进入负缓存。
const TRANSIENT_READ_CODES = new Set(['RANCH_FARM_PRIORITY', 'RANCH_BUDGET_BUSY', 'RANCH_BUSY',
  'RANCH_FARM_BUSY', 'RANCH_SCENE_RECOVERING']);
const validQuoteId = id => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);

function raisedShine(animal) {
  return animal && !animal.shineConflict && (animal.shineCubId || animal.mutation?.mutation_type === 2);
}

// The game can pause growth before the last grass is consumed. Only a
// positive machine reading and an occupied pen with its own server deadline
// justify another read. Never sum shared grass reported by multiple pens.
function nextFeedChange(data, view) {
  const now = data?.serverTime;
  const rows = data?.facilities;
  if (!Number.isSafeInteger(now) || now <= 0 || !Array.isArray(rows) || !Array.isArray(data.animals)
    || !data.animals.length || (view === 'shine' && (!data.shine?.unlocked || !data.animals.some(raisedShine)))) return 0;
  if (!rows.some(row => row?.active === true && row.moduleType === 8
    && Number.isSafeInteger(row.feed?.count) && row.feed.count > 0)) return 0;
  let next = Infinity;
  for (const row of rows) {
    const room = row?.ranch;
    if (row?.active !== true || ![6, 7].includes(row.moduleType)
      || !Number.isSafeInteger(room?.count) || room.count < 1) continue;
    const grass = room.grass;
    if (typeof grass?.amount !== 'string' || !/^[1-9]\d*$/.test(grass.amount)) continue;
    const raw = grass.emptyAtMs;
    const at = typeof raw === 'string' && /^[1-9]\d{0,15}$/.test(raw) ? Number(raw) : raw;
    if (Number.isSafeInteger(at) && at > now && at - now <= 7 * 86400000) next = Math.min(next, at);
  }
  return Number.isFinite(next) ? next : 0;
}

// A stage boundary expires only the affected read. It never grants a harvest,
// starts production or turns a partial message into an eligible animal.
function nextShineChange(data) {
  const now = data?.serverTime;
  if (!data?.shine?.unlocked || !Number.isSafeInteger(now) || now <= 0 || !Array.isArray(data.animals)) return 0;
  // The lab can reset while every exhibit is full. Only a new snapshot
  // supplies the refreshed quota, even when the previous one was exhausted.
  const reset = data.shine.remaining?.resetAt;
  let next = Number.isSafeInteger(reset) && reset > now && reset - now <= 7 * 86400000 ? reset : Infinity;
  // A slot can fill before either a growing animal or the normal read cache
  // expires. Use one clock for the complete snapshot, including an empty coop.
  for (const entry of data.shine.display?.entries || []) {
    const at = entry?.production?.nextAt;
    if (entry?.slot > 0 && Number.isSafeInteger(at) && at > now && at - now <= 14460000)
      next = Math.min(next, at);
  }
  for (const animal of data.animals) {
    if (!raisedShine(animal) || animal.canHarvest || animal.canProduce || animal.grassBlocked) continue;
    for (const deadline of [animal.infantReadyAtMs, animal.growReadyAtMs, animal.deliveringUntilMs,
      animal.produceReadyAtMs, animal.matureReadyAtMs]) {
      const at = Number(deadline);
      if (Number.isSafeInteger(at) && at > now && at - now <= 7 * 86400000) next = Math.min(next, at);
    }
  }
  return Number.isFinite(next) ? next : 0;
}

// Each connection can enter the pasture once. Queue only cache misses,
// scoped to this account generation. A failed view does not block another.
async function readPasture(entry, load) {
  const prior = entry.pastureRead;
  const start = () => load(true);
  const current = prior ? prior.then(start, start) : load(false);
  entry.pastureRead = current;
  try { return await current; }
  finally { if (entry.pastureRead === current) delete entry.pastureRead; }
}

function registerAdminRanchRoutes(context) {
  const { app, provider, activityReader, sendProviderError } = context;
  const readScopes = new Map();
  const stateKey = (id, scope, view, shop) => `ranch:${view}:${shop}:${scope}:${id}`;
  function clearScope(id, entry) {
    if (!entry || readScopes.get(id) !== entry) return;
    readScopes.delete(id);
    for (const view of RANCH_VIEWS) {
      for (const shop of RANCH_SHOPS) activityReader.clear(stateKey(id, entry.scope, view, shop));
    }
  }
  function readScope(id) {
    try {
      const scope = provider.getGamePanelReadScope(id);
      return typeof scope === 'string' && scope.length > 0 ? scope : null;
    } catch { return null; }
  }
  const stillAuthorized = (req, id) => context.getAccountIdFromRequest(req) === id && context.canAccessAccount(req, id);
  const denyAccess = res => res.status(403).json({ ok: false, error: '无权访问此账号' });
  const unavailable = res => res.status(409).json({ ok: false, error: '账号连接或业务状态已变化，请重新读取牧场' });
  async function account(req, res, needsConnection = true) {
    const id = getAuthorizedAccountId(req, res, context);
    if (!id || (needsConnection && !requireConnectedAccount(res, provider, id, '账号未连接，暂时无法读取牧场'))) return '';
    if (!await provider.isAccountRunning(id)) { res.status(409).json({ ok: false, error: '账号未运行' }); return ''; }
    return id;
  }
  const respond = (res, result) => result?.ok === true ? res.json(result)
    : res.status(result?.code === 'RANCH_READ_FAILED' ? 502 : 409).json(result || { ok: false, error: '牧场响应无效' });
  app.get('/api/ranch/automation', async (req, res) => {
    const id = await account(req, res, false); if (!id) return;
    try { return respond(res, await provider.getRanchAutomation(id)); }
    catch (error) { return sendProviderError(res, error); }
  });
  app.post('/api/ranch/automation', async (req, res) => {
    const id = await account(req, res, false); if (!id) return;
    try { return respond(res, await provider.setRanchAutomation(id, req.body)); }
    catch (error) { return sendProviderError(res, error); }
  });
  async function readFriends(req, res, list) {
    const id = await account(req, res); if (!id) return;
    const gid = req.query?.gid;
    if (!list && (typeof gid !== 'string' || !/^[1-9]\d{0,18}$/.test(gid) || BigInt(gid) > (1n << 63n) - 1n))
      return res.status(400).json({ ok: false, error: '好友账号无效' });
    if (!stillAuthorized(req, id)) return denyAccess(res);
    const scope = readScope(id);
    if (!scope) return unavailable(res);
    try {
      const result = list ? await provider.getRanchFriends(id) : await provider.getRanchFriend(id, gid, req.query.lookup === '1');
      if (!stillAuthorized(req, id)) return denyAccess(res);
      if (readScope(id) !== scope) return unavailable(res);
      return respond(res, result);
    } catch (error) {
      if (!stillAuthorized(req, id)) return denyAccess(res);
      if (readScope(id) !== scope) return unavailable(res);
      return sendProviderError(res, error);
    }
  }
  app.get('/api/ranch/friend', (req, res) => readFriends(req, res, false));
  app.get('/api/ranch/friends', (req, res) => readFriends(req, res, true));
  app.post('/api/ranch/friend-panel/open', async (req, res) => {
    const id = await account(req, res); if (!id) return;
    if (!stillAuthorized(req, id)) return denyAccess(res);
    const scope = readScope(id);
    if (!scope) return unavailable(res);
    try {
      const result = await provider.reportRanchFriendPanel(id);
      if (result?.ok && result.data?.completed) {
        for (const view of ['tasks', 'overview']) {
          for (const shop of RANCH_SHOPS) activityReader.clear(stateKey(id, scope, view, shop));
        }
      }
      if (!stillAuthorized(req, id)) return denyAccess(res);
      if (readScope(id) !== scope) return unavailable(res);
      return respond(res, result);
    } catch (error) { return sendProviderError(res, error); }
  });
  async function readOperation(req, res, clean) {
    const id = await account(req, res); if (!id) return;
    const operationId = req.query?.operationId;
    if (!validQuoteId(operationId)) return res.status(400).json({ ok: false, error: '操作记录无效' });
    if (!stillAuthorized(req, id)) return denyAccess(res);
    const scope = readScope(id);
    if (!scope) return unavailable(res);
    try {
      const result = clean ? await provider.getRanchCleanOperation(id, operationId) : await provider.getRanchOperation(id, operationId);
      if (!stillAuthorized(req, id)) return denyAccess(res);
      if (readScope(id) !== scope) return unavailable(res);
      return respond(res, result);
    } catch (error) { return sendProviderError(res, error); }
  }
  app.get('/api/ranch/clean-operation', (req, res) => readOperation(req, res, true));
  app.get('/api/ranch/operation', (req, res) => readOperation(req, res, false));
  app.get('/api/ranch/state', async (req, res) => {
    const id = await account(req, res); if (!id) return;
    const view = String(req.query?.view || 'animals'); const shop = String(req.query?.shopId || '5');
    if (!RANCH_VIEWS.includes(view) || !RANCH_SHOPS.includes(shop)) return res.status(400).json({ ok: false, error: '牧场页面或商店参数无效' });
    if (!stillAuthorized(req, id)) return denyAccess(res);
    const scope = readScope(id);
    // A worker can fill an empty pen or sell its products between two reads.
    // Retire all views for this account together, including stale in-flight reads.
    const revision = provider.getStatus(id)?.ranchStateRevision || 0;
    let entry = readScopes.get(id);
    if (entry?.scope !== scope || entry.revision !== revision) {
      clearScope(id, entry);
      if (!scope) return unavailable(res);
      entry = { scope, revision, changeWindows: new Map() };
      readScopes.set(id, entry);
    }
    const key = stateKey(id, scope, view, shop);
    const window = entry.changeWindows.get(key);
    if (window && (Date.now() >= window.until || Date.now() < window.receivedAt)) {
      entry.changeWindows.delete(key);
      activityReader.clear(key);
    }
    const giftDay = ['overview', 'mallGift'].includes(view) ? ranchDay(Date.now()) : null;
    if (giftDay && entry.mallGiftDay !== giftDay) {
      for (const giftView of ['overview', 'mallGift']) {
        for (const shopId of RANCH_SHOPS) activityReader.clear(stateKey(id, scope, giftView, shopId));
      }
      entry.mallGiftDay = giftDay;
    }
    const currentGiftDay = () => !giftDay || entry.mallGiftDay === giftDay && ranchDay(Date.now()) === giftDay;
    const giftDayChanged = () => respond(res, { ok: false, code: 'RANCH_STATE_CHANGED', error: '牧场礼包已切换日期，请刷新后重试' });
    function currentScope() {
      if (readScopes.get(id) !== entry) return false;
      if (readScope(id) === scope) return true;
      clearScope(id, entry);
      return false;
    }
    try {
      const pasture = PASTURE_VIEWS.has(view);
      const load = async (waited = false) => {
        // Check again after any queue wait, before acquiring the scene.
        if (waited) {
          const running = await provider.isAccountRunning(id);
          const status = provider.getStatus(id);
          if (!running || !status?.connection?.connected || (status.ranchStateRevision || 0) !== revision)
            clearScope(id, entry);
        }
        if (!currentScope()) throw new Error('牧场连接已变化');
        if (!currentGiftDay()) throw new Error('牧场礼包已切换日期');
        if (!stillAuthorized(req, id)) {
          activityReader.clear(key);
          throw new Error('无权访问此账号');
        }
        try { return await provider.getRanchState(id, view, shop); }
        finally { currentScope(); }
      };
      const result = await activityReader.read(key, () => pasture ? readPasture(entry, load) : load());
      if (result.value?.ok === false && TRANSIENT_READ_CODES.has(result.value.code)) activityReader.clear(key);
      if (!stillAuthorized(req, id)) return denyAccess(res);
      if (!currentScope()) return unavailable(res);
      if (!currentGiftDay()) return giftDayChanged();
      const serverTime = result.value?.data?.serverTime;
      if (giftDay && result.value?.ok === true && (!Number.isFinite(serverTime) || ranchDay(serverTime) !== giftDay))
        return giftDayChanged();
      const recoveryRequired = result.value?.ok === true
        ? result.value.data?.sceneRecoveryRequired : result.value?.sceneRecoveryRequired;
      if (recoveryRequired === true) activityReader.clear(key);
      const response = { ...result.value, upstreamCached: result.upstreamCached };
      const data = response.data;
      // The animals tab uses the overview. Overlay both the daily gift
      // receipt and the feed clock without changing the cached result.
      if (giftDay && data?.mallGift && provider.getStatus(id)?.ranchClaimedGiftDay === giftDay)
        response.data = { ...data, mallGift: { ...data.mallGift, status: 'claimed' } };
      if (pasture && result.value?.ok === true && !recoveryRequired) {
        const feedAt = nextFeedChange(data, view);
        const shineAt = view === 'shine' ? nextShineChange(data) : 0;
        const at = feedAt && shineAt ? Math.min(feedAt, shineAt) : feedAt || shineAt;
        if (at) {
          // Base the countdown on elapsed server time even on a cached read.
          // Do not mutate a shared snapshot or restart its clock on a cache hit.
          let timer = entry.changeWindows.get(key);
          if (!timer || timer.serverTime !== data.serverTime || timer.at !== at) {
            const receivedAt = Date.now();
            timer = { serverTime: data.serverTime, at, receivedAt, until: receivedAt + (at - data.serverTime) };
            entry.changeWindows.set(key, timer);
          }
          const elapsed = Math.max(0, Date.now() - timer.receivedAt);
          const clock = deadline => ({ at: deadline, remainingMs: Math.max(0, deadline - timer.serverTime - elapsed) });
          response.data = { ...response.data };
          if (feedAt) response.data.feedChange = clock(feedAt);
          if (view === 'shine') response.data.shine = { ...data.shine, nextChange: clock(at) };
        } else {
          entry.changeWindows.delete(key);
        }
      }
      return respond(res, response);
    } catch (error) {
      if (!stillAuthorized(req, id)) return denyAccess(res);
      if (!currentScope()) return unavailable(res);
      if (!currentGiftDay()) return giftDayChanged();
      return sendProviderError(res, error);
    }
  });
  app.post('/api/ranch/prepare', async (req, res) => {
    const id = await account(req, res); if (!id) return;
    try {
      const result = await provider.prepareRanchAction(id, req.body?.action, req.body?.input || {});
      if (!result?.ok) activityReader.clear(id);
      return respond(res, result);
    } catch (error) { return sendProviderError(res, error); }
  });
  app.post('/api/ranch/operate', async (req, res) => {
    const id = await account(req, res); if (!id) return;
    const quoteId = req.body?.quoteId;
    if (typeof quoteId !== 'string' || !/^[a-f0-9-]{36}$/.test(quoteId)) return res.status(400).json({ ok: false, error: '确认记录无效' });
    let finished = false;
    const cancel = () => {
      if (!finished && !res.writableEnded) void Promise.resolve(provider.cancelRanchAction(id, quoteId)).catch(() => {});
    };
    req.on?.('aborted', cancel); res.on?.('close', cancel);
    try {
      const result = await provider.operateRanch(id, quoteId);
      activityReader.clear(id);
      if (!res.destroyed) return respond(res, result);
    } catch (error) { if (!res.destroyed) return sendProviderError(res, error); }
    finally { finished = true; req.off?.('aborted', cancel); res.off?.('close', cancel); }
  });
  app.post('/api/ranch/reconcile-feed', async (req, res) => {
    const id = await account(req, res); if (!id) return;
    const receiptId = req.body?.operationId;
    if (typeof receiptId !== 'string' || !/^[a-f0-9-]{36}$/.test(receiptId))
      return res.status(400).json({ ok: false, error: '牧草单据无效' });
    try { return respond(res, await provider.acknowledgeRanch(id, { feedReceiptId: receiptId })); }
    catch (error) { return sendProviderError(res, error); }
  });
  app.post('/api/ranch/cancel', async (req, res) => {
    const id = await account(req, res, false); if (!id) return;
    if (!stillAuthorized(req, id)) return denyAccess(res);
    const quoteId = req.body?.quoteId;
    if (!validQuoteId(quoteId)) return res.status(400).json({ ok: false, error: '确认记录无效' });
    try {
      const result = await provider.cancelRanchAction(id, quoteId);
      if (result?.ok !== true) return respond(res, result);
      if (result.data?.cancelled !== true) return res.status(409).json({ ok: false, error: '无法取消这条牧场确认记录' });
      activityReader.clear(id);
      return respond(res, result);
    } catch (error) { return sendProviderError(res, error); }
  });
  app.post('/api/ranch/acknowledge', async (req, res) => {
    const id = await account(req, res); if (!id) return;
    try { const result = await provider.acknowledgeRanch(id, req.body?.operationId); activityReader.clear(id); return respond(res, result); }
    catch (error) { return sendProviderError(res, error); }
  });
}
module.exports = { registerAdminRanchRoutes };
