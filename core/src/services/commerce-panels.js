'use strict';

const { getGameRequestDeferral } = require('../utils/game-request-deferral');

// A cache belongs to one login. The request itself is the generation token:
// invalidating stock or a quote also retires pending reads and their errors.
function createPanelCache(cooldownMessage, changedMessage = '商品已更新，请刷新') {
  let owner;
  let entries = new Map();
  const pending = new Map();
  let reading = 0;

  function clear() {
    owner = undefined;
    entries.clear();
    pending.clear();
  }

  async function read(key, current, ttlMs, load) {
    if (!current.valid()) throw new Error('账号连接已变更，请刷新');
    if (owner?.key !== current.key || owner?.connection !== current.connection) clear();
    owner = current;
    const entry = entries.get(key);
    if (entry?.until > Date.now()) return entry.value;
    if (pending.has(key)) return pending.get(key);
    if (entry?.retryAfter > Date.now()) throw new Error(cooldownMessage);

    // Publish the promise before calling a loader, even when it throws
    // synchronously. An invalidated read cannot poison the next cooldown.
    const request = Promise.resolve().then(async () => {
      try {
        if (!current.valid() || pending.get(key) !== request) throw new Error('账号连接已变更，请刷新');
        const value = await load();
        if (!current.valid()) throw new Error('账号连接已变更，请刷新');
        if (pending.get(key) !== request) throw new Error(changedMessage);
        entries.set(key, { value, until: Date.now() + ttlMs });
        return value;
      } catch (error) {
        if (pending.get(key) === request && current.valid() && !getGameRequestDeferral(error))
          entries.set(key, { retryAfter: Date.now() + ttlMs });
        throw error;
      } finally {
        if (pending.get(key) === request) pending.delete(key);
        reading--;
      }
    });
    reading++;
    pending.set(key, request);
    return request;
  }

  function restore(snapshot) {
    clear();
    entries = new Map(Object.entries(snapshot || {}));
  }
  function peek(key, current) {
    if (!owner || !current || owner.key !== current.key || owner.connection !== current.connection
      || !owner.valid() || !current.valid()) return undefined;
    const entry = entries.get(key);
    return entry?.until > Date.now() ? entry.value : undefined;
  }

  return { read, peek, clear, restore, snapshot: () => Object.fromEntries(entries), idle: () => reading === 0 };
}

const shops = createPanelCache('商店读取冷却中，请稍后再试');
const catalog = createPanelCache('商城目录读取冷却中，请稍后再试');

module.exports = { createPanelCache, shops, catalog };
