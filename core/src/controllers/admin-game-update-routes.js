const { capturePanelAccess, getAuthorizedAccountId, requireConnectedAccount } = require('./admin-activity-route-helpers');
const { getUpdateCatalog: readLocalUpdateCatalog } = require('../services/update-catalog');
const { travelPanelError } = require('../services/operation-error-meta');
const { createActivityReadCache } = require('./activity-read-cache');
const { getActivityUpdateState } = require('../services/activity-update-monitor');
const { annualReportOpen, readAnnualReport } = require('../services/annual-report');
const { reunionOpen, readReunionEvents } = require('../services/reunion-events');
const { getSnowyWishSummary, snowyWishPhase, readSnowyWish } = require('../services/snowy-wish-summary');

function registerAdminGameUpdateRoutes(context) {
  const { app, provider, getAccountIdFromRequest, canAccessAccount, sendProviderError } = context;
  const routeContext = { getAccountIdFromRequest, canAccessAccount };
  const panelChanged = new Error('面板状态已变化');
  const panelReads = createActivityReadCache({ cacheFailure: error => error !== panelChanged });
  const inventoryReads = createActivityReadCache({ cacheFailure: error => error !== panelChanged });
  const inventories = new Map();
  const inventoryKind = {
    getFriendItems: 'friend', setFriendItemPolicy: 'friend', useFriendItem: 'friend',
    getRareSeedShop: 'rare', setRareSeedPolicy: 'rare',
  };
  function invalidate(slot) {
    const old = inventories.get(slot);
    if (old) inventoryReads.clear(old.key);
    inventories.delete(slot);
  }
  const retiredQingmeiRoutes = [
    ['get', '/api/activity/qingmei'],
    ['get', '/api/activity/qingmei/progress'],
    ['post', '/api/activity/qingmei/policy'],
    ['post', '/api/activity/qingmei/daily-seed/claim'],
    ['post', '/api/activity/qingmei/brew/start'],
    ['post', '/api/activity/qingmei/brew/continue'],
    ['post', '/api/activity/qingmei/brew/settle'],
  ];
  for (const [verb, url] of retiredQingmeiRoutes) {
    app[verb](url, (req, res) => {
      if (!getAuthorizedAccountId(req, res, routeContext)) return;
      return res.status(410).json({ ok: false, error: '琼酿活动已结束，未结算奖励请查看游戏邮箱' });
    });
  }
  const actions = [
    ['get', '/api/friend-items', 'getFriendItems'],
    ['post', '/api/friend-items/policy', 'setFriendItemPolicy'],
    ['post', '/api/friend-items/use', 'useFriendItem'],
    ['get', '/api/shop/rare', 'getRareSeedShop'],
    ['post', '/api/shop/rare/policy', 'setRareSeedPolicy'],
    ['get', '/api/activity/pet-travel', 'getPetTravel'],
    ['get', '/api/activity/pet-travel/diaries', 'getPetDiaries'],
    ['get', '/api/activity/pet-travel/friends', 'getTravelFriends'],
    ['get', '/api/activity/pet-travel/cards', 'getTravelCards'],
    ['post', '/api/activity/pet-travel/policy', 'setPetTravelPolicy'],
    ['post', '/api/activity/pet-travel/action', 'runPetTravelAction'],
  ];
  for (const [verb, url, method] of actions) {
    app[verb](url, async (req, res) => {
      const id = getAuthorizedAccountId(req, res, routeContext);
      if (!id) return;
      if (!requireConnectedAccount(res, provider, id, '账号未连接，请先登录')) return;
      const access = capturePanelAccess(context, req, id);
      if (access.rejectChanged(res)) return;
      const kind = inventoryKind[method];
      const slot = kind && JSON.stringify([id, kind]);
      const writing = slot && verb === 'post';
      let generation;
      const stale = () => generation && inventories.get(slot) !== generation;
      if (writing) invalidate(slot);
      try {
        const args = verb === 'post' ? [req.body]
          : method === 'getPetDiaries' ? [{ cursor: req.query?.cursor }]
            : method === 'getTravelCards' ? [{ card: req.query?.card }] : [];
        let result;
        if (slot && !writing) {
          generation = inventories.get(slot);
          if (generation?.scope !== access.scope) {
            invalidate(slot);
            generation = { scope: access.scope, key: JSON.stringify([id, kind, access.scope]) };
            inventories.set(slot, generation);
          }
          result = (await inventoryReads.read(generation.key, () => {
            if (access.status() !== 200 || stale()) throw panelChanged;
            return provider[method](id);
          })).value;
        } else result = await provider[method](id, ...args);
        if (access.rejectChanged(res, stale())) return;
        return res.json({ ok: true, data: result });
      } catch (error) {
        if (access.rejectChanged(res, stale())) return;
        const detail = travelPanelError(error?.travelCode);
        if (detail) return res.status(detail.status).json({ ok: false, code: detail.code || error.travelCode, error: detail.message });
        return sendProviderError(res, error);
      } finally {
        // A read started while the write was in progress may still have seen pre-write stock.
        if (writing && inventories.get(slot)?.scope === access.scope) invalidate(slot);
      }
    });
  }
  const panelConnections = new Map();
  let panelReadSequence = 0;

  function clearPanelRead(connection, kind) {
    const read = connection.reads.get(kind);
    if (!read) return;
    connection.reads.delete(kind);
    panelReads.clear(read.key);
  }

  function observePanelConnection(accountId, scope) {
    const previous = panelConnections.get(accountId);
    if (previous?.scope === scope) return previous;
    if (previous) {
      for (const kind of previous.reads.keys()) clearPanelRead(previous, kind);
      panelConnections.delete(accountId);
    }
    if (!scope) return null;
    const connection = { scope, reads: new Map() };
    panelConnections.set(accountId, connection);
    return connection;
  }

  async function readPanelState(read, load, isCurrent, access) {
    read.waiters.add(access.status);
    try {
      return await panelReads.read(read.key, async () => {
        // Deferred dispatch and each subsequent read need a still-authorized waiter.
        const checkAccess = () => {
          if (!isCurrent()) throw panelChanged;
          if (![...read.waiters].some(check => check() === 200)) {
            panelReads.clear(read.key);
            throw panelChanged;
          }
        };
        checkAccess();
        const value = await load(checkAccess);
        if (!isCurrent()) throw panelChanged;
        return value;
      });
    } finally {
      read.waiters.delete(access.status);
    }
  }

  const guardedPanels = [
    { path: '/api/activity/annual-report', kind: 'annual', offline: '暂时无法读取年度报告入口' },
    { path: '/api/activity/reunion-events', kind: 'reunion', offline: '暂时无法读取活动列表' },
    { path: '/api/activity/snowy-wish', kind: 'snowy-wish', offline: '暂时无法读取雪乡进度' },
    { path: '/api/activity/snowy-wish/panel', method: 'getSnowyWishPanel', field: 'data', offline: '暂时无法读取雪乡进度' },
    { path: '/api/activity/snowy-wish/action', method: 'runSnowyWishAction', field: 'data', offline: '无法操作雪乡活动', writing: true },
    { path: '/api/activity/snowy-wish/policy', method: 'setSnowyWishPolicy', field: 'data', offline: '无法保存雪乡设置', writing: true },
    { path: '/api/activity/dog-state', method: 'getDogReadPanel', kind: 'dog-state', offline: '暂时无法读取游戏状态' },
    { path: '/api/activity/collection-state', method: 'getCollectionReadPanel', kind: 'collection-state', offline: '暂时无法读取游戏状态' },
    { path: '/api/activity/emails', method: 'getEmailSnapshot', field: 'snapshot', offline: '暂时无法读取邮箱快照' },
    { path: '/api/activity/game-update-evidence', method: 'getGameUpdateEvidence', field: 'evidence', offline: '暂时无法采集更新证据' },
    { path: '/api/dog/feed', method: 'feedDog', field: 'data', offline: '无法投喂', writing: true },
  ];
  for (const { path, method, kind, field, offline, writing } of guardedPanels) {
    app[writing ? 'post' : 'get'](path, async (req, res) => {
      const accountId = getAuthorizedAccountId(req, res, routeContext);
      if (!accountId) return;
      let access, connection, read, wishRevision;
      const wish = path.startsWith('/api/activity/snowy-wish');
      let dispatchedWrite = false;
      const wishPhase = kind === 'snowy-wish' ? snowyWishPhase() : null;
      const cacheKind = wishPhase === null ? kind : `${kind}:${wishPhase}`;
      const isCurrent = () => panelConnections.get(accountId) === connection
        && (!wish || wishRevision === connection?.wishRevision)
        && (!read || connection.reads.get(cacheKind) === read);
      const rejectChanged = stale => access?.rejectChanged(res, stale || !isCurrent());
      try {
        if (!requireConnectedAccount(res, provider, accountId, `账号未连接，${offline}`)) {
          observePanelConnection(accountId, null);
          return;
        }
        access = capturePanelAccess(context, req, accountId);
        connection = observePanelConnection(accountId, access.scope);
        wishRevision = connection?.wishRevision;
        if (rejectChanged()) return;
        if (wish && connection.wishWriting)
          return res.status(409).json({ ok: false, error: '雪乡操作进行中，请稍后刷新' });
        if (wish && writing && (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)))
          return res.status(400).json({ ok: false, error: '雪乡操作参数无效，请刷新' });
        if (kind) {
          const closed = () => (kind === 'reunion' && !reunionOpen()) || (kind === 'annual' && !annualReportOpen());
          if (closed()) return res.json({ ok: true, state: { active: false } });
          if (wishPhase === '') return res.json({ ok: true, state: { available: false } });
          read = connection.reads.get(cacheKind);
          if (!read) {
            read = { key: ++panelReadSequence, waiters: new Set() };
            connection.reads.set(cacheKind, read);
          }
          const load = checkAccess => {
            if (kind === 'annual') return readAnnualReport(provider, accountId);
            if (kind === 'reunion') return readReunionEvents(provider, accountId);
            if (wishPhase) return readSnowyWish(provider, accountId, wishPhase, checkAccess);
            return provider[method](accountId);
          };
          const { value, upstreamCached } = await readPanelState(read, load, isCurrent, access);
          if (rejectChanged()) return;
          if (closed()) return res.json({ ok: true, state: { active: false } });
          if (wishPhase && snowyWishPhase() !== wishPhase) return res.json({ ok: true, state: { available: false } });
          return res.json({ ok: true, state: value, upstreamCached });
        }
        dispatchedWrite = Boolean(writing);
        if (wish && writing) {
          // 写入发出后即使超时也可能已生效。废弃旧读，写入期间不允许重建进度缓存。
          connection.wishWriting = true;
          connection.wishRevision = ++panelReadSequence;
          wishRevision = connection.wishRevision;
          for (const name of connection.reads.keys()) {
            if (name.startsWith('snowy-wish:')) clearPanelRead(connection, name);
          }
        }
        const result = await provider[method](accountId, writing ? req.body : {});
        if (rejectChanged()) return;
        if (wish && (!result || typeof result !== 'object' || Array.isArray(result))) throw new Error('缺少雪乡面板');
        if (field === 'evidence' && result) {
          const snowyWish = getSnowyWishSummary(getActivityUpdateState().report);
          if (snowyWish) return res.json({ ok: true, evidence: { ...result, snowyWish } });
        }
        return res.json({ ok: true, [field]: result });
      } catch (error) {
        if (rejectChanged(error === panelChanged)) return;
        if (kind === 'reunion' || kind === 'annual') return res.status(502).json({ ok: false, error: '活动列表读取失败' });
        if (wish) {
          const busy = error?.code === 'SEASON_WISH_SNOWY_BUSY';
          if (error?.business === true && (busy || error.code === 'SEASON_WISH_SNOWY_REFUSED')
            && typeof error.message === 'string' && error.message.length > 0 && error.message.length <= 100)
            return res.status(busy ? 409 : 400).json({ ok: false, error: error.message });
          return res.status(502).json({ ok: false, error: writing
            ? '雪乡操作结果未确认，请刷新核对后再决定是否重试' : '暂时无法读取雪乡进度' });
        }
        return sendProviderError(res, error);
      } finally {
        if (dispatchedWrite && panelConnections.get(accountId) === connection) {
          if (wish) connection.wishWriting = false;
          else clearPanelRead(connection, 'dog-state');
        }
      }
    });
  }

  app.get('/api/activity/game-update-catalog', async (req, res) => {
    const accountId = getAuthorizedAccountId(req, res, routeContext);
    if (!accountId) return;
    try {
      const catalog = readLocalUpdateCatalog();
      res.json({
        ok: true,
        catalog,
        localOnly: true,
        ownership: 'unknown',
        activation: 'unknown',
        note: '本地目录不含账号实时持有、星级和展台；请使用手动只读状态查询，未接入新游戏写入口',
      });
    } catch (error) {
      res.status(500).json({ ok: false, error: error?.message || '本地藏品目录读取失败' });
    }
  });
}

module.exports = { registerAdminGameUpdateRoutes, readLocalUpdateCatalog };
