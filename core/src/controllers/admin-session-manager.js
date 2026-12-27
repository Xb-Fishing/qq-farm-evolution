const crypto = require('node:crypto');
const fs = require('node:fs');
const { getDataFile } = require('../config/runtime-paths');
const userStore = require('../models/user-store');

const SESSIONS_FILE = getDataFile('admin-sessions.json');
// Keep short-lived administrative checks out of the persistent device limit.
const MAX_SESSIONS = 20;
const MAX_TEMPORARY = 8;
const TEMPORARY_LIFETIME = 10 * 60 * 1000;

function createAdminSessionManager({ logger, getIo }) {
  const temporary = new Map();
  const adminSessions = new Map();

  function persistSessions() {
    const file = `${SESSIONS_FILE  }.${  crypto.randomUUID()  }.tmp`;
    try {
      const list = [...adminSessions.entries()]
        .filter(([token]) => !temporary.has(token))
        .map(([token, user]) => ({ token, user }));
      fs.writeFileSync(file, JSON.stringify(list), { flag: 'wx', mode: 0o600 });
      fs.renameSync(file, SESSIONS_FILE);
    } catch (err) {
      try { fs.unlinkSync(file); } catch { /* No temporary file. */ }
      logger.warn('会话持久化写入失败', { error: err.message });
    }
  }

  try {
    const raw = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    for (const item of (Array.isArray(raw) ? raw : []).slice(-MAX_SESSIONS)) {
      if (item?.token && userStore.getUserAccessState(item.user?.username).state === 'active') {
        adminSessions.set(item.token, item.user);
      }
    }
    if (adminSessions.size > 0) {
      logger.info(`已恢复 ${adminSessions.size} 个持久化会话`);
    }
  } catch { }

  function generateAdminToken() {
    return crypto.randomBytes(24).toString('hex');
  }

  function sendUnauthorized(res) {
    return res.status(401).json({
      ok: false,
      error: 'Unauthorized',
      code: 'ADMIN_SESSION_INVALID',
    });
  }

  function logAdminSessionEvent(event, reason, username) {
    logger.info(event, {
      reason,
      username,
    });
  }

  function createAdminSession(user, { temporarySession = false } = {}) {
    if (userStore.getUserAccessState(user?.username).state !== 'active') return null;
    const token = generateAdminToken();
    if (temporarySession) {
      if (temporary.size >= MAX_TEMPORARY)
        invalidateAdminSessionAndDisconnect(temporary.keys().next().value);
      const timer = setTimeout(() => invalidateAdminSessionAndDisconnect(token), TEMPORARY_LIFETIME);
      timer.unref?.();
      temporary.set(token, timer);
      adminSessions.set(token, user);
      return token;
    }
    if (adminSessions.size - temporary.size >= MAX_SESSIONS) {
      const oldest = [...adminSessions.keys()].find(key => !temporary.has(key));
      adminSessions.delete(oldest);
      disconnectAdminTokenSockets(oldest);
    }
    adminSessions.set(token, user);
    persistSessions();
    return token;
  }

  function invalidateAdminSession(token) {
    if (!adminSessions.delete(token)) return;
    if (temporary.has(token)) {
      clearTimeout(temporary.get(token));
      temporary.delete(token);
    } else {
      persistSessions();
    }
  }

  function disconnectAdminTokenSockets(token) {
    const io = typeof getIo === 'function' ? getIo() : null;
    if (!io) return;
    for (const socket of io.sockets.sockets.values()) {
      String(socket.data.adminToken || '') === String(token)
        && socket.disconnect(true);
    }
  }

  function invalidateAdminSessionAndDisconnect(token) {
    invalidateAdminSession(token);
    disconnectAdminTokenSockets(token);
  }

  function invalidateAdminSessions(predicate) {
    for (const [token, session] of adminSessions.entries()) {
      if (predicate(session, token))
        invalidateAdminSessionAndDisconnect(token);
    }
  }

  function updateAdminSessions(predicate, updateSession) {
    let changed = false;
    for (const [token, session] of adminSessions.entries()) {
      if (predicate(session, token)) {
        updateSession(session, token);
        adminSessions.set(token, session);
        changed = true;
      }
    }
    if (changed) persistSessions();
  }

  function requireAdminToken(req, res, next) {
    const token = req.headers['x-admin-token'];
    if (!token || !hasToken(token))
      return sendUnauthorized(res);
    req.adminToken = token;
    req.currentUser = adminSessions.get(token);
    const access = userStore.getUserAccessState(req.currentUser?.username);
    if (access.state !== 'active') {
      invalidateAdminSessionAndDisconnect(token);
      return res.status(403).json({
        ok: false,
        error: access.message || '账号不可用，请联系管理员',
        errorType: access.error || access.state,
      });
    }
    // Persist recent-use order on the next change, not on every status poll.
    adminSessions.delete(token);
    adminSessions.set(token, req.currentUser);
    next();
  }

  function cleanupInvalidAdminSessions() {
    for (const [token, user] of adminSessions.entries()) {
      if (userStore.getUserAccessState(user?.username).state === 'active') continue;
      invalidateAdminSessionAndDisconnect(token);
      logAdminSessionEvent('admin session force logout', 'owner_changed', user.username);
    }
  }

  function hasToken(token) {
    return adminSessions.has(token) && userStore.getUserAccessState(adminSessions.get(token)?.username).state === 'active';
  }

  function getSession(token) {
    return hasToken(token) ? adminSessions.get(token) : null;
  }

  return {
    cleanupInvalidAdminSessions,
    createAdminSession,
    getSession,
    hasToken,
    invalidateAdminSessionAndDisconnect,
    invalidateAdminSessions,
    requireAdminToken,
    updateAdminSessions,
  };
}

module.exports = {
  createAdminSessionManager,
};
