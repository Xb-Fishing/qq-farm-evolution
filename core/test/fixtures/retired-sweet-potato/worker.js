const { getSweetPotatoReadScope, getSweetPotatoActivity } = require('./activity');

// Historical Worker read dispatch with a synthetic connection.
async function dispatchHistoricalSweetPotatoMethod(method, args, getWs) {
  if (method !== 'getSweetPotatoReadScope' && method !== 'getSweetPotatoActivity') throw new Error('Unknown method');
  const socket = getWs();
  if (socket?.readyState !== 1) throw new Error('账号未就绪（未登录或连接未打开），请稍后重试');
  const scope = getSweetPotatoReadScope(socket);
  if (method === 'getSweetPotatoReadScope') return scope;
  if (scope === null || scope !== args[0]) throw new Error('账号连接已变化，请重新读取');
  return getSweetPotatoActivity(() => getWs() === socket && socket.readyState === 1);
}

module.exports = { dispatchHistoricalSweetPotatoMethod };
