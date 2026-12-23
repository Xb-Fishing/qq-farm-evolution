'use strict';

const { createHash } = require('node:crypto');
const {
  createNapcatQqLoginManager,
  sanitizeNapcatConfigInput,
  isConfigured,
  safeError,
} = require('../services/napcat-qq-login');

function isAdmin(user) {
  return !!user && (user.role === 'admin' || user.role === 'super_admin');
}

function registerAdminNapcatLoginRoutes({
  app,
  requireAdminToken,
  store,
  manager = createNapcatQqLoginManager({ store }),
}) {
  function session(req, res) {
    let valid = false;
    // 这个中间件会刷新 currentUser/adminToken，不能信任 await 之前的副本。
    requireAdminToken(req, res, () => { valid = true; });
    if (!valid || !req.currentUser?.username || !req.adminToken) return null;
    const owner = createHash('sha256')
      .update(JSON.stringify([req.currentUser.username, req.adminToken]))
      .digest('hex');
    return { owner, user: req.currentUser };
  }

  function currentConfig() {
    return { ...store.getNapcatLoginConfig() };
  }

  function publicConfig(config) {
    const { enabled, napcatBase, packetBase } = config;
    return { enabled, napcatBase, packetBase };
  }

  app.get('/api/qq-login/napcat/config', (req, res) => {
    const current = session(req, res);
    if (!current) return;
    const config = currentConfig();
    if (!isAdmin(current.user) || req.mengkaNtBridge) {
      return res.json({
        ok: true,
        data: {
          enabled: false,
          adminOnly: true,
        },
      });
    }
    res.json({
      ok: true,
      data: {
        enabled: isConfigured(config),
        adminOnly: false,
        config: publicConfig(config),
      },
    });
  });

  app.post('/api/qq-login/napcat/config', (req, res) => {
    const current = session(req, res);
    if (!current) return;
    if (!isAdmin(current.user) || req.mengkaNtBridge) {
      return res.status(403).json({ ok: false, error: '需要管理员权限' });
    }
    try {
      const config = sanitizeNapcatConfigInput(req.body, currentConfig());
      const saved = store.setNapcatLoginConfig(config);
      res.json({
        ok: true,
        data: {
          enabled: isConfigured(saved),
          adminOnly: false,
          config: publicConfig(saved),
        },
      });
    } catch (error) {
      if (error.code === 'CONFIG_INVALID') return res.status(400).json({ ok: false, error: error.message });
      res.status(500).json({ ok: false, error: '扫码配置保存失败' });
    }
  });

  const actionMethods = {
    create: 'create',
    status: 'status',
    code: 'code',
    cancel: 'cancel',
  };
  const noTaskActions = new Set(['create']);
  for (const [action, method] of Object.entries(actionMethods)) {
    app.post(`/api/qq-login/napcat/${action}`, async (req, res) => {
      const current = session(req, res);
      if (!current) return;
      if (!isAdmin(current.user) || req.mengkaNtBridge) return res.status(403).json({ ok: false, error: '需要管理员权限' });
      const { owner } = current;
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return res.status(400).json({ ok: false, error: 'QQ 扫码请求参数无效', code: 'INVALID' });
      }
      const keys = Object.keys(body);
      const noTask = noTaskActions.has(action);
      if (keys.some(key => key !== 'taskId') || (noTask && keys.length)
        || (!noTask && (typeof body.taskId !== 'string' || !body.taskId || body.taskId.length > 128))) {
        return res.status(400).json({ ok: false, error: 'QQ 扫码请求参数无效', code: 'INVALID' });
      }
      let taskId = noTask ? '' : body.taskId;
      let disconnected = false;
      const cancelTask = () => {
        if (!taskId) return;
        void manager.cancel(owner, taskId).catch(() => {});
      };
      const onClose = () => {
        if (res.writableEnded) return;
        disconnected = true;
        cancelTask();
      };
      res.once('close', onClose);
      req.once('aborted', onClose);
      try {
        const isCurrent = () => {
          if (disconnected || res.writableEnded || res.destroyed) return false;
          const next = session(req, res);
          return next?.owner === owner && isAdmin(next.user) && !req.mengkaNtBridge;
        };
        const data = await manager[method](owner, body.taskId, isCurrent);
        if (!taskId && typeof data?.taskId === 'string') taskId = data.taskId;
        const latest = disconnected || res.writableEnded ? null : session(req, res);
        if (disconnected || (latest?.owner !== owner || !isAdmin(latest?.user))) {
          if (taskId) await manager.cancel(owner, taskId).catch(() => {});
          if (!disconnected && latest && !res.destroyed && !res.writableEnded) {
            res.status(401).json({ ok: false, error: 'QQ 扫码会话已失效' });
          }
          return;
        }
        if (!res.destroyed && !res.writableEnded) res.json({ ok: true, data });
      } catch (error) {
        const latest = disconnected || res.writableEnded ? null : session(req, res);
        if (taskId && (disconnected || (latest?.owner !== owner || !isAdmin(latest?.user)))) {
          await manager.cancel(owner, taskId).catch(() => {});
        }
        if (!disconnected && latest?.owner === owner && isAdmin(latest.user) && !res.destroyed && !res.writableEnded) {
          res.json({ ok: false, ...safeError(error) });
        } else if (!disconnected && latest && !res.destroyed && !res.writableEnded) {
          res.status(401).json({ ok: false, error: 'QQ 扫码会话已失效' });
        }
      } finally {
        res.removeListener('close', onClose);
        req.removeListener('aborted', onClose);
      }
    });
  }
}

module.exports = { registerAdminNapcatLoginRoutes };
