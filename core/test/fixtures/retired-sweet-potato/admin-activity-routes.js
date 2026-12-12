const { createActivityReadCache } = require('../../../src/controllers/activity-read-cache');
const { registerAdminSweetPotatoTradeRoutes, sweetPotatoCacheKey } = require('./admin-sweet-potato-trade-routes');
const { getAuthorizedAccountId, requireConnectedAccount } = require('../../../src/controllers/admin-activity-route-helpers');
const { sweetPotatoOutsideWindow } = require('./activity');

function registerSweetPotatoRoute(context) {
  const { app, provider, activityReader, getAccountIdFromRequest, canAccessAccount, sendProviderError } = context;
  app.get('/api/activity/sweet-potato', async (req, res) => {
    const accountId = getAuthorizedAccountId(req, res, context);
    if (!accountId) return;
    const sendActivity = (activity, upstreamCached = false) => {
      if (!res.headersSent && !res.writableEnded && !res.destroyed)
        return res.json({ ok: true, accountId, activity, upstreamCached });
    };
    const sameAccount = () => getAccountIdFromRequest(req) === accountId && canAccessAccount(req, accountId);
    let key;
    try {
      const outside = sweetPotatoOutsideWindow();
      if (outside) return sendActivity(outside);
      if (!requireConnectedAccount(res, provider, accountId, '账号未连接，暂时无法读取以薯换福')) return;
      const scope = provider.getGamePanelReadScope(accountId);
      if (!scope) throw new Error('账号连接已变化，请重新读取');
      const socketScope = await provider.getSweetPotatoReadScope(accountId);
      if (!Number.isSafeInteger(socketScope) || socketScope <= 0)
        throw new Error('账号连接已变化，请重新读取');
      key = sweetPotatoCacheKey(accountId, scope, socketScope);
      function checkCurrent() {
        try {
          if (!sameAccount()) throw new Error('账号授权已变化，请重新读取');
          const outside = sweetPotatoOutsideWindow();
          if (outside) {
            activityReader.clear(key);
            return outside;
          }
          if (provider.getGamePanelReadScope(accountId) !== scope)
            throw new Error('账号连接已变化，请重新读取');
          return null;
        } catch (error) {
          activityReader.clear(key);
          throw error;
        }
      }
      const initial = checkCurrent();
      if (initial) return sendActivity(initial);
      let result, readError;
      try {
        result = await activityReader.read(key, async () => {
          const outside = checkCurrent();
          if (outside) return outside;
          const activity = await provider.getSweetPotatoActivity(accountId, socketScope);
          const expired = checkCurrent();
          if (expired) return expired;
          if (!['available', 'unknown', 'unavailable'].includes(activity?.status))
            throw new Error('以薯换福响应无效');
          return activity;
        });
      } catch (error) {
        readError = error || new Error('以薯换福读取失败');
      }
      const beforeScopeRead = checkCurrent();
      if (beforeScopeRead) return sendActivity(beforeScopeRead);
      const currentSocketScope = await provider.getSweetPotatoReadScope(accountId);
      const expired = checkCurrent();
      if (expired) return sendActivity(expired);
      if (currentSocketScope !== socketScope) {
        activityReader.clear(key);
        throw new Error('账号连接已变化，请重新读取');
      }
      if (readError) throw readError;
      return sendActivity(result.value, result.upstreamCached);
    } catch (error) {
      if (!sameAccount()) return sendProviderError(res, new Error('账号授权已变化，请重新读取'));
      const outside = sweetPotatoOutsideWindow();
      if (outside) {
        if (key) activityReader.clear(key);
        return sendActivity(outside);
      }
      return sendProviderError(res, error);
    }
  });
}

function registerHistoricalSweetPotatoRoutes(context) {
  const routeContext = { ...context, activityReader: createActivityReadCache() };
  registerSweetPotatoRoute(routeContext);
  registerAdminSweetPotatoTradeRoutes(routeContext);
}

module.exports = { registerHistoricalSweetPotatoRoutes };
