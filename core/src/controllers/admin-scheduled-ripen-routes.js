'use strict';

const { hasAccountSubject } = require('./admin-account-access');
const scheduledRipen = require('../services/scheduled-ripen-state');

function registerScheduledRipenRoutes({ app, provider, canAccessAccount }) {
  const endpoint = '/api/accounts/:id/scheduled-ripen';

  function withAccount(handler) {
    return async (req, res) => {
      if (!hasAccountSubject(req.currentUser)) return res.status(401).json({ ok: false, error: '未登录' });
      const id = String(req.params.id || '').trim();
      if (!id || !canAccessAccount(req, id)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
      try {
        const data = await handler(id, req);
        if (!data) return res.status(404).json({ ok: false, error: '账号不存在' });
        return res.json({ ok: true, data });
      } catch (error) {
        if (error.code === 'SCHEDULED_RIPEN_INVALID') return res.status(400).json({ ok: false, error: error.message });
        return res.status(500).json({ ok: false, error: '无法读取或保存定时催熟设置' });
      }
    };
  }

  app.get(endpoint, withAccount(id => scheduledRipen.getSettings(id)));
  app.put(endpoint, withAccount((id, req) => {
    const saved = scheduledRipen.saveSettings(id, req.body);
    if (saved) {
      try { Promise.resolve(provider?.refreshScheduledRipen?.(id)).catch(() => {}); }
      catch { /* The durable setting also applies when the next worker starts. */ }
    }
    return saved;
  }));
}

module.exports = { registerScheduledRipenRoutes };
