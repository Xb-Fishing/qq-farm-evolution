const { capturePanelAccess, getAuthorizedAccountId } = require('./admin-activity-route-helpers');
const { mysteryQuote } = require('../services/mystery-quote');

function registerAdminMysteryShopRoutes(context) {
  const { app, provider, sendProviderError } = context;

  function handle(operation, { read = false } = {}) {
    return async (req, res) => {
      const accountId = getAuthorizedAccountId(req, res, context);
      if (!accountId) return;

      const access = capturePanelAccess(context, req, accountId);
      try {
        const offline = !access.scope && read && !provider.getStatus(accountId)?.connection?.connected;
        if (offline) {
          if (access.status() === 403) return access.rejectChanged(res);
          return res.json({ ok: false, error: '获取神秘商人失败: 账号未运行' });
        } else if (access.rejectChanged(res)) return;
        const quote = !read && mysteryQuote(req.body);
        if (!read && (!quote || req.body.accountId !== String(accountId))) {
          return res.status(400).json({ ok: false, error: '缺少当前账号的有效神秘商人报价，请刷新页面并重新确认' });
        }
        const data = await (read ? provider[operation](accountId) : provider[operation](accountId, quote));
        if (!access.rejectChanged(res)) res.json({ ok: true, data });
      } catch (error) {
        if (!access.rejectChanged(res)) sendProviderError(res, error);
      }
    };
  }

  app.get('/api/shop/mystery', handle('getMysteryShop', { read: true }));
  app.post('/api/shop/mystery/buy', handle('buyMysteryShopGoods'));
  app.post('/api/shop/mystery/abandon', handle('abandonMysteryShop'));
}

module.exports = { registerAdminMysteryShopRoutes };
