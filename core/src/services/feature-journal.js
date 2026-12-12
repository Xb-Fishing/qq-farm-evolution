'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { getDataDir } = require('../config/runtime-paths');
const commerce = require('./manual-commerce');
const { strictBudgetRejection, strictServerBusinessError } = require('./operation-error-meta');

const fingerprint = data => crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
const isInt = (n, min = 0, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(n) && n >= min && n <= max;
const sockets = new WeakMap();

// Only short-lived confirmations are bound to a live connection. Pending
// declarations stay keyed to the account across socket and Worker changes.
function connectionKey(owner) {
  const socket = owner.connection;
  if (socket && !sockets.has(socket)) sockets.set(socket, crypto.randomUUID());
  return [owner.key, socket && sockets.get(socket)];
}

function files(kind, owner, root) {
  const file = commerce.safeTarget(root, path.join(root, 'game-actions', `${owner}.${kind}.json`));
  return {
    read() {
      try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 * 1024) throw new Error('操作记录文件不安全或过大');
        return JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (err) {
        if (err.code === 'ENOENT') return undefined;
        throw new Error('本地操作记录不可读，已暂停提交');
      }
    },
    write(data) {
      try {
        commerce.safeTarget(root, file);
        commerce.writeCommerceRecord(file, data);
      } catch {
        throw new Error('本地操作记录保存失败，已停止后续提交');
      }
    },
  };
}

// The two features share the existing account commerce mutex. Record the exact
// operation before sending. A timeout or a missing reply never authorizes a replay.
function createFeatureJournal(kind, deps = {}) {
  const ownership = deps.ownership || commerce.ownership;
  const now = deps.now || (() => require('../utils/utils').getServerTimeMs());
  const send = deps.rpc || ((...args) => require('./shop-travel-rpc').rpc(...args));
  const open = (owner, initial, validate) => {
    const io = files(kind, owner.account, deps.dir || getDataDir());
    const stored = io.read();
    const record = stored === undefined ? {
      version: 1, owner: owner.account, revision: 0, ...initial(),
    } : stored;
    if (record?.version !== 1 || record.owner !== owner.account || !isInt(record.revision)
      || !validate(record)) throw new Error('账号操作记录格式错误，已停止自动操作');
    return { record, save: () => io.write(record) };
  };

  return function run({ initial, validate, active, bindConnection }, task, current) {
    const owner = ownership();
    const assertCurrent = () => {
      if (!owner.valid() || (current && !current())) throw Object.assign(new Error('账号连接或运行状态变化，请刷新'), { code: 'COMMERCE_OWNER' });
    };
    const context = open(owner, initial, validate);
    if (current && !active(context.record)) return Promise.resolve(null);
    return commerce.exclusive(async () => {
      assertCurrent();
      const { record, save } = context;
      const session = bindConnection ? connectionKey(owner) : [];
      const readScope = bindConnection ? fingerprint(session) : undefined;
      const revision = () => fingerprint([kind, owner.account, record.revision, ...session]);
      const update = (request, policy) => {
        if (request?.revision !== revision()) throw new Error('账号或设置已变化，请刷新后再保存');
        assertCurrent();
        record.policy = policy;
        record.revision++;
        save();
      };
      const read = async (method, input) => {
        assertCurrent();
        const result = await send(method, input);
        assertCurrent();
        return result;
      };
      async function write(method, input) {
        assertCurrent();
        save();
        let result;
        try {
          result = await send(method, input);
        } catch (err) {
          const rejected = strictServerBusinessError(err);
          if (rejected) return { rejected: rejected.code };
          if (strictBudgetRejection(err) || (err?.isLocalRequestRejection === true && err.outcome === 'not_sent'
            && err.isServerBusinessError !== true && err.serverErrorCode == null && err.unknown !== true && err.business !== true))
            return { unsent: true };
          return { unknown: true };
        }
        assertCurrent();
        return { reply: result };
      }
      const result = await task({ record, save, now, readScope, revision, update, read, write, assertCurrent, owner: owner.account });
      assertCurrent();
      return result;
    });
  };
}

module.exports = { createFeatureJournal, isInt, fingerprint };
