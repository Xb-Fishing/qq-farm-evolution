const { capturePanelAccess, getAuthorizedAccountId } = require('./admin-activity-route-helpers');

function registerAdminMysteryShopRoutes(context) {
  const { app, provider, sendProviderError } = context;

  function handle(operation, { read = false, buy = false } = {}) {
    return async (req, res) => {
      const accountId = getAuthorizedAccountId(req, res, context);
      if (!accountId) return;

      const access = capturePanelAccess(context, req, accountId);
      try {
        const npcId = buy ? Number(req.body?.npcId) || 0 : 0;
        const invalidNpc = buy && npcId <= 0;
        const offline = !access.scope && (read || invalidNpc) && !provider.getStatus(accountId)?.connection?.connected;
        if (offline) {
          if (access.status() === 403) return access.rejectChanged(res);
          if (read) return res.json({ ok: false, error: '获取神秘商人失败: 账号未运行' });
        } else if (access.rejectChanged(res)) return;
        if (invalidNpc) return res.status(400).json({ ok: false, error: '缺少神秘商人 ID' });

        const data = await (buy ? provider[operation](accountId, npcId) : provider[operation](accountId));
        if (!access.rejectChanged(res)) res.json({ ok: true, data });
      } catch (error) {
        if (!access.rejectChanged(res)) sendProviderError(res, error);
      }
    };
  }

  app.get('/api/shop/mystery', handle('getMysteryShop', { read: true }));
  app.post('/api/shop/mystery/buy', handle('buyMysteryShopGoods', { buy: true }));
  app.post('/api/shop/mystery/abandon', handle('abandonMysteryShop'));
}

module.exports = { registerAdminMysteryShopRoutes };
