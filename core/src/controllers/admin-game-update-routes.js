const { capturePanelAccess, getAuthorizedAccountId, requireConnectedAccount } = require('./admin-activity-route-helpers');
const { getUpdateCatalog: readLocalUpdateCatalog } = require('../services/update-catalog');
const { travelPanelError } = require('../services/operation-error-meta');
const { createActivityReadCache } = require('./activity-read-cache');

const { readInviteGifts, inSeason: inviteSeason } = require('../services/invite-gifts');

function registerAdminGameUpdateRoutes(context) {
  const { app, provider, getAccountIdFromRequest, canAccessAccount, sendProviderError } = context;
  const routeContext = { getAccountIdFromRequest, canAccessAccount };
  const panelReads = createActivityReadCache();
  const panelChanged = new Error('面板状态已变化');
  const inventoryReads = createActivityReadCache({ cacheFailure: error => error !== panelChanged });
  const inventories = new Map();
  const inventoryKind = {
    getInviteGifts: 'invite',
    getFriendItems: 'friend', setFriendItemPolicy: 'friend', useFriendItem: 'friend',
    getRareSeedShop: 'rare', setRareSeedPolicy: 'rare',
  };
  function invalidate(slot) {
    const old = inventories.get(slot);
    if (old) inventoryReads.clear(old.key);
    inventories.delete(slot);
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
    ['get', '/api/activity/invite-gifts', 'getInviteGifts'],
    // 琼酿换万金（黑布林）活动 2026-12-18 新一期
    ['get', '/api/activity/qingmei', 'getQingmeiActivity'],
    ['get', '/api/activity/qingmei/progress', 'getQingmeiProgress'],
    ['post', '/api/activity/qingmei/policy', 'setQingmeiPolicy'],
    ['post', '/api/activity/qingmei/daily-seed/claim', 'claimQingmeiDailySeed'],
    ['post', '/api/activity/qingmei/brew/start', 'startQingmeiBrew'],
    ['post', '/api/activity/qingmei/brew/continue', 'continueQingmeiBrew'],
    ['post', '/api/activity/qingmei/brew/settle', 'settleQingmeiBrew'],
  ];
  for (const [verb, url, method] of actions) {
    app[verb](url, async (req, res) => {
      const id = getAuthorizedAccountId(req, res, routeContext);
      if (!id) return;
      if (!requireConnectedAccount(res, provider, id, '账号未连接，请先登录')) return;
      const access = capturePanelAccess(context, req, id);
      if (access.rejectChanged(res)) return;
      const kind = inventoryKind[method];
      if (kind === 'invite' && !inviteSeason()) return res.json({ ok: true, data: { available: false } });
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
            const check = () => {
              if (access.status() !== 200 || stale()) throw panelChanged;
            };
            check();
            if (kind === 'invite') return readInviteGifts(provider, id, check);
            return provider[method](id);
          })).value;
        } else result = await provider[method](id, ...args);
        if (access.rejectChanged(res, stale())) return;
        if (kind === 'invite' && !inviteSeason()) result = { available: false };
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
  const panelScopes = new Map();
  for (const [kind, method] of [['dog-state', 'getDogReadPanel'], ['collection-state', 'getCollectionReadPanel']]) {
    app.get(`/api/activity/${kind}`, async (req, res) => {
      const accountId = getAuthorizedAccountId(req, res, routeContext);
      if (!accountId) return;
      try {
        if (!requireConnectedAccount(res, provider, accountId, '账号未连接，暂时无法读取游戏状态')) return;
        const scope = provider.getGamePanelReadScope(accountId); const slot = `${kind}:${accountId}`; const key = `${kind}:${scope}`;
        const previous = panelScopes.get(slot);
        if (previous && previous !== key) panelReads.clear(previous);
        panelScopes.set(slot, key);
        const current = () => panelScopes.get(slot) === key && provider.getGamePanelReadScope(accountId) === scope;
        const result = await panelReads.read(key, async () => {
          const value = await provider[method](accountId);
          if (!current()) throw new Error('账号或连接已变化，请重新读取');
          return value;
        });
        if (!current()) throw new Error('账号或连接已变化，请重新读取');
        res.json({ ok: true, state: result.value, upstreamCached: result.upstreamCached });
      } catch (error) { sendProviderError(res, error); }
    });
  }

  app.post('/api/dog/feed', async (req, res) => {
    const accountId = getAuthorizedAccountId(req, res, routeContext);
    if (!accountId) return;
    try {
      if (!requireConnectedAccount(res, provider, accountId, '账号未连接，无法投喂')) return;
      const result = await provider.feedDog(accountId, req.body);
      res.json({ ok: true, data: result });
    } catch (error) { sendProviderError(res, error); }
    finally { const key = panelScopes.get(`dog-state:${accountId}`); if (key) panelReads.clear(key); }
  });

  app.get('/api/activity/emails', async (req, res) => {
    const accountId = getAuthorizedAccountId(req, res, routeContext);
    if (!accountId) return;
    try {
      if (!requireConnectedAccount(res, provider, accountId, '账号未连接，暂时无法读取邮箱快照')) return;
      const snapshot = await provider.getEmailSnapshot(accountId, {});
      res.json({ ok: true, snapshot });
    } catch (error) {
      sendProviderError(res, error);
    }
  });

  app.get('/api/activity/game-update-evidence', async (req, res) => {
    const accountId = getAuthorizedAccountId(req, res, routeContext);
    if (!accountId) return;
    try {
      if (!requireConnectedAccount(res, provider, accountId, '账号未连接，暂时无法采集更新证据')) return;
      const evidence = await provider.getGameUpdateEvidence(accountId, {});
      res.json({ ok: true, evidence });
    } catch (error) {
      sendProviderError(res, error);
    }
  });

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
