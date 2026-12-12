const { capturePanelAccess, getAuthorizedAccountId, requireConnectedAccount } = require('./admin-activity-route-helpers');

function registerAdminSolarCalendarRoutes(context) {
  const { app, provider, activityReader, sendProviderError } = context;
  const slots = new Map();
  function invalidate(id, entry = slots.get(id)) {
    if (entry && slots.get(id) === entry) {
      slots.delete(id);
      if (entry.key) activityReader.clear(entry.key);
    }
  }

  for (const write of [false, true]) app[write ? 'post' : 'get']('/api/activity/festival', async (req, res) => {
    const id = getAuthorizedAccountId(req, res, context);
    if (!id || !requireConnectedAccount(res, provider, id, '账号未连接，暂时无法读取节日签到')) return;
    const access = capturePanelAccess(context, req, id);
    if (access.rejectChanged(res)) return;
    // Reserve the generation before any Worker lookup. A late lookup must
    // never displace a newer connection or start after a completed write.
    let entry = slots.get(id);
    if (entry?.scope !== access.scope) {
      invalidate(id, entry);
      entry = { scope: access.scope };
      slots.set(id, entry);
    }
    const previous = entry.key;
    const rejectStale = (stale = false) => {
      if (!access.rejectChanged(res, stale || slots.get(id) !== entry)) return false;
      if (!entry.writing && slots.get(id) === entry && access.status() !== 200) invalidate(id, entry);
      return true;
    };
    let connection;
    try {
      const running = await provider.isAccountRunning(id);
      if (rejectStale()) return;
      if (!running) {
        if (!entry.writing) invalidate(id, entry);
        return res.status(409).json({ ok: false, error: '账号未运行' });
      }
      connection = await provider.getCalendarConnection(id);
    } catch (error) {
      if (!rejectStale()) return sendProviderError(res, error);
      return;
    }
    const key = JSON.stringify(['festival', id, access.scope, connection]);
    if (rejectStale(!Number.isSafeInteger(connection) || connection <= 0
      || (entry.key !== previous && entry.key !== key))) return;
    if (entry.key && entry.key !== key) {
      invalidate(id, entry);
      entry = { scope: access.scope };
      slots.set(id, entry);
    }
    entry.key = key;
    if (entry.writing) return res.status(409).json({ ok: false, error: '节日操作进行中，请稍后刷新' });
    if (write) {
      entry.writing = true;
      activityReader.clear(key);
    }
    let result, failure;
    try {
      result = write
        ? await provider.operateSolarCalendar(id, req.body?.action, req.body?.input || {}, connection)
        : await activityReader.read(key, () => {
          if (slots.get(id) !== entry || entry.writing || access.status() !== 200) throw new Error('节令状态已变化');
          return provider.getSolarCalendar(id, connection);
        });
    } catch (error) {
      failure = error || new Error('节日请求失败');
    }
    try {
      // The second check is local Worker state, including on cache hits/errors.
      if (rejectStale(!write && entry.writing)) return;
      const current = await provider.getCalendarConnection(id);
      if (rejectStale((!write && entry.writing) || current !== connection)) {
        if (current !== connection && !entry.writing) invalidate(id, entry);
        return;
      }
      if (failure?.business) return res.status(400).json({ ok: false, error: failure.message, code: failure.code });
      if (failure) return sendProviderError(res, failure);
      return res.json(write ? result : { ok: true, calendar: result.value, upstreamCached: result.upstreamCached });
    } catch (error) {
      invalidate(id, entry);
      if (!access.rejectChanged(res)) return sendProviderError(res, error);
    } finally {
      if (write) invalidate(id, entry);
    }
  });
}
module.exports = { registerAdminSolarCalendarRoutes };
