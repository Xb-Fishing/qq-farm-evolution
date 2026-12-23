'use strict';
const { createHash } = require('node:crypto');
const { qqLoginGateway, safeError, sanitizeQqAuthGatewayConfig } = require('../services/qq-login-gateway');

function isAdmin(user) {
  return !!user && (user.role === 'admin' || user.role === 'super_admin');
}

function registerAdminQqLoginRoutes({ app, requireAdminToken, manager = qqLoginGateway, store = null }) {
  function session(req, res) {
    let valid = false;
    // This middleware refreshes currentUser/adminToken; never trust a pre-await copy alone.
    requireAdminToken(req, res, () => { valid = true; });
    if (!valid || !req.currentUser?.username || !req.adminToken) return null;
    const owner = createHash('sha256').update(JSON.stringify([req.currentUser.username, req.adminToken])).digest('hex');
    return { owner, user: req.currentUser };
  }
  app.get('/api/qq-login/config', (req, res) => {
    const current = session(req, res);
    if (current) res.json({ ok: true, data: { enabled: manager.config().enabled === true } });
  });

  function publicConfig({ enabled, endpoint }) {
    return { enabled, endpoint };
  }
  function gatewayConfigView() {
    return store?.getQqAuthGatewayConfig?.() || { enabled: false, endpoint: '', signature: '' };
  }

  app.get('/api/qq-login/gateway/config', (req, res) => {
    const current = session(req, res);
    if (!current) return;
    const enabled = manager.config().enabled === true;
    if (!isAdmin(current.user) || req.mengkaNtBridge) {
      return res.json({ ok: true, data: { enabled, adminOnly: true } });
    }
    res.json({
      ok: true,
      data: {
        enabled,
        adminOnly: false,
        config: publicConfig(gatewayConfigView()),
      },
    });
  });

  app.post('/api/qq-login/gateway/config', (req, res) => {
    const current = session(req, res);
    if (!current) return;
    if (!isAdmin(current.user) || req.mengkaNtBridge) {
      return res.status(403).json({ ok: false, error: '需要管理员权限' });
    }
    if (!store?.setQqAuthGatewayConfig) {
      return res.status(500).json({ ok: false, error: '授权网关配置存储不可用' });
    }
    let config;
    try { config = sanitizeQqAuthGatewayConfig(req.body, gatewayConfigView()); }
    catch (error) { return res.status(400).json({ ok: false, error: error.message }); }
    try {
      const saved = store.setQqAuthGatewayConfig(config);
      res.json({
        ok: true,
        data: {
          enabled: manager.config().enabled === true,
          adminOnly: false,
          config: publicConfig(saved),
        },
      });
    } catch {
      res.status(500).json({ ok: false, error: '授权网关配置保存失败' });
    }
  });

  for (const action of ['create', 'status', 'code', 'cancel']) {
    app.post(`/api/qq-login/${action}`, async (req, res) => {
      const auth = session(req, res);
      if (!auth) return;
      const { owner } = auth;
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return res.status(400).json({ ok: false, error: 'QQ 扫码请求参数无效', code: 'INVALID' });
      }
      const keys = Object.keys(body);
      if (keys.some(key => key !== 'taskId') || (action === 'create' && keys.length)
        || (action !== 'create' && (typeof body.taskId !== 'string' || !body.taskId || body.taskId.length > 128))) {
        return res.status(400).json({ ok: false, error: 'QQ 扫码请求参数无效', code: 'INVALID' });
      }
      let disconnected = false;
      const cancel = () => {
        if (res.writableEnded) return;
        disconnected = true;
        void manager.cancelOwner(owner).catch(() => {});
      };
      res.once('close', cancel);
      req.once('aborted', cancel);
      try {
        const data = await manager[action](owner, body.taskId);
        const currentSession = disconnected ? null : session(req, res);
        if (currentSession?.owner !== owner) {
          await manager.cancelOwner(owner).catch(() => {});
          if (!disconnected && !res.destroyed && !res.writableEnded) res.status(401).json({ ok: false, error: 'QQ 扫码会话已失效' });
          return;
        }
        if (!res.destroyed && !res.writableEnded) res.json({ ok: true, data });
      } catch (error) {
        const currentSession = disconnected ? null : session(req, res);
        if (currentSession?.owner !== owner) await manager.cancelOwner(owner).catch(() => {});
        if (!disconnected && currentSession?.owner === owner && !res.destroyed && !res.writableEnded) {
          res.json({ ok: false, ...safeError(error) });
        } else if (!disconnected && !res.destroyed && !res.writableEnded) {
          res.status(401).json({ ok: false, error: 'QQ 扫码会话已失效' });
        }
      } finally {
        res.removeListener('close', cancel);
        req.removeListener('aborted', cancel);
      }
    });
  }
}
module.exports = { registerAdminQqLoginRoutes };
