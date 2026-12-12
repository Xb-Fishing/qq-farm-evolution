function getAuthorizedAccountId(req, res, { getAccountIdFromRequest, canAccessAccount }) {
  const accountId = getAccountIdFromRequest(req);
  if (!accountId) {
    res.status(400).json({
      ok: false,
      error: "Missing x-account-id",
    });
    return null;
  }

  if (!canAccessAccount(req, accountId)) {
    res.status(403).json({
      ok: false,
      error: "无权访问此账号",
    });
    return null;
  }

  return accountId;
}

function isAccountConnected(provider, accountId) {
  const status = provider.getStatus(accountId);
  return !!(status && status.connection && status.connection.connected);
}

// Capture the binding and Worker generation *before* the first await. A late
// error belongs to the original account just as much as a successful reply.
function capturePanelAccess(context, req, id) {
  function scopeOf() {
    try {
      if (context.provider.getStatus(id)?.connection?.connected !== true) return null;
      const scope = context.provider.getGamePanelReadScope(id);
      return typeof scope === 'string' && scope ? scope : null;
    } catch { return null; }
  }
  const scope = scopeOf();
  function status() {
    if (context.getAccountIdFromRequest(req) !== id || !context.canAccessAccount(req, id)) return 403;
    return scope && scopeOf() === scope ? 200 : 409;
  }
  function rejectChanged(res, stale = false) {
    const code = status();
    if (code === 200 && !stale) return false;
    res.status(code === 403 ? 403 : 409).json({ ok: false, error: code === 403
      ? '无权访问此账号' : '账号连接或状态已变化，请刷新后核对' });
    return true;
  }
  return { scope, status, rejectChanged };
}

function requireConnectedAccount(res, provider, accountId, error) {
  if (isAccountConnected(provider, accountId)) return true;

  res.json({
    ok: false,
    error,
  });
  return false;
}

function isActivityNotListedError(error) {
  return /未由当前 ActivityService\.List 下发/.test(String(error?.message || error || ''));
}

function sendActivityUnavailable(res, error) {
  if (!isActivityNotListedError(error)) return false;
  res.json({
    ok: false,
    unavailable: true,
    error: String(error.message || error),
  });
  return true;
}

module.exports = {
  capturePanelAccess,
  getAuthorizedAccountId,
  isActivityNotListedError,
  requireConnectedAccount,
  sendActivityUnavailable,
};
