'use strict';

const { getAuthorizedAccountId, capturePanelAccess } = require('./admin-activity-route-helpers');

const allowed = ['tasks', 'menu', 'events', 'friends', 'study', 'staff'];
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const invalid = res => res.status(400).json({ ok: false, error: '餐厅请求无效，请刷新后再试' });

function registerAdminRestaurantRoutes(context) {
  const { app, provider, sendProviderError } = context;
  function route(method, path, parse) {
    app[method](`/api/restaurant/${path}`, async (req, res) => {
      const account = getAuthorizedAccountId(req, res, context);
      if (!account) return;
      const access = capturePanelAccess(context, req, account);
      if (access.rejectChanged(res)) return;
      const args = parse(req);
      if (!args) return invalid(res);
      try {
        const [api, ...input] = args;
        const result = await provider[api](account, ...input);
        if (access.rejectChanged(res)) return;
        res.set?.('Cache-Control', 'no-store');
        return res.json(result || { ok: false, error: '未取得餐厅响应' });
      } catch (error) {
        if (!access.rejectChanged(res)) return sendProviderError(res, error);
      }
    });
  }
  route('get', 'state', ({ query: { view = 'tasks', friend } }) => {
    if (!allowed.includes(view)) return null;
    if (friend !== undefined && (!['friends', 'study'].includes(view) || typeof friend !== 'string'
      || !/^[1-9]\d{0,18}$/.test(friend) || BigInt(friend) > 9223372036854775807n)) return null;
    return ['getRestaurantState', view, friend];
  });
  route('post', 'operate', ({ body }) => typeof body?.quoteId === 'string' && uuid.test(body.quoteId)
    && Object.keys(body).length === 1 && ['operateRestaurant', body.quoteId]);
  route('get', 'automation', () => ['getRestaurantAutomation']);
  route('post', 'automation', ({ body }) => typeof body?.revision === 'string'
    && (body.policy || (typeof body.checkedReceiptId === 'string' && /^[a-f0-9]{64}$/.test(body.checkedReceiptId)))
    && Object.keys(body).length === 2 + (body.policy && body.acceptMoochRisk === true ? 1 : 0)
      + (body.policy && body.acceptMoochRepeatRisk === true ? 1 : 0)
      + (body.policy && body.acceptHireCost === true ? 1 : 0)
      + (body.policy && body.acceptStudyCost === true ? 1 : 0)
    && ['setRestaurantAutomation', body]);
}

module.exports = { registerAdminRestaurantRoutes };
