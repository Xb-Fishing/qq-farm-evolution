const { registerAdminRanchRoutes } = require('./admin-ranch-routes');
const { registerAdminActivityUpdateRoutes } = require('./admin-activity-update-routes');
const { registerAdminOfficialAnnouncementRoutes } = require('./admin-official-announcement-routes');
const { createActivityReadCache } = require('./activity-read-cache');
const { registerAdminSolarCalendarRoutes } = require('./admin-solar-calendar-routes');
const { registerAdminGameUpdateRoutes } = require('./admin-game-update-routes');
// 退役活动的专属路由仅供历史回归，通用活动、公告与节令继续注册。
function registerAdminActivityRoutes({
  app,
  provider,
  store,
  getAccountIdFromRequest,
  canAccessAccount,
  sendProviderError,
  requireAdminToken,
}) {
  const routeContext = {
    app,
    provider,
    getAccountIdFromRequest,
    canAccessAccount,
    sendProviderError,
    activityReader: createActivityReadCache(),
  };

  registerAdminRanchRoutes(routeContext);
  require('./admin-restaurant-routes').registerAdminRestaurantRoutes(routeContext);
  registerAdminSolarCalendarRoutes(routeContext);
  registerAdminOfficialAnnouncementRoutes(routeContext);
  registerAdminGameUpdateRoutes(routeContext);
  registerAdminActivityUpdateRoutes({ app, provider, store, requireAdminToken });
}

module.exports = { registerAdminActivityRoutes };
