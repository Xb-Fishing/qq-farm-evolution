'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { getDataDir } = require('../config/runtime-paths');
const commerce = require('./manual-commerce');
const { classifyWriteFailure } = require('./operation-error-meta');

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

function unreadableJournal() {
  return Object.assign(new Error('本地操作记录不可读，已暂停提交'), { code: 'FEATURE_JOURNAL_UNREADABLE' });
}

function files(kind, owner, root) {
  let file;
  try {
    file = commerce.safeTarget(root, path.join(root, 'game-actions', `${owner}.${kind}.json`));
  } catch {
    throw unreadableJournal();
  }
  return {
    read() {
      try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 * 1024) throw new Error('操作记录文件不安全或过大');
        return JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (err) {
        if (err.code === 'ENOENT') return undefined;
        throw unreadableJournal();
      }
    },
    backup(original) {
      const stamp = fingerprint(original);
      if (fingerprint(this.read() || null) !== stamp) throw new Error('操作记录已变更，请刷新');
      const copy = commerce.safeTarget(root, file + '.' + stamp.slice(0, 16) + '.bak');
      try {
        const stat = fs.lstatSync(copy);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 * 1024
          || fingerprint(JSON.parse(fs.readFileSync(copy, 'utf8'))) !== stamp) throw new Error('原操作记录备份不一致');
      } catch (failure) {
        if (failure.code !== 'ENOENT') throw new Error('原操作记录备份不可用，已保留原记录');
        commerce.writeCommerceRecord(copy, original);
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
  const open = (owner, initial, validate, migrate) => {
    const io = files(kind, owner.account, deps.dir || getDataDir());
    const stored = io.read();
    const record = stored === undefined ? {
      version: 1, owner: owner.account, revision: 0, ...initial(),
    } : stored;
    const fail = () => { throw Object.assign(new Error('账号操作记录格式错误，已停止自动操作'), { code: 'FEATURE_JOURNAL_INVALID' }); };
    if (record?.version !== 1 || record.owner !== owner.account || !isInt(record.revision)) fail();
    if (validate(record)) return { record, save: () => io.write(record) };
    // Only an account's own known-format journal can be migrated. Keep the
    // original until the replacement has passed the same strict validation.
    if (!stored || !migrate || !isInt(record.revision + 1)) fail();
    const repaired = migrate(structuredClone(record));
    if (!repaired || repaired.version !== record.version || repaired.owner !== record.owner
      || repaired.revision !== record.revision || !validate(repaired)) fail();
    repaired.revision++;
    return { record: repaired, save: () => io.write(repaired), migrate: () => {
      io.backup(stored);
      io.write(repaired);
    } };
  };

  return function run({ initial, validate, active, bindConnection, migrate }, task, current) {
    const owner = ownership();
    const assertCurrent = () => {
      if (!owner.valid() || (current && !current())) throw Object.assign(new Error('账号连接或运行状态变化，请刷新'), { code: 'COMMERCE_OWNER' });
    };
    const context = open(owner, initial, validate, migrate);
    if (current && !active(context.record)) return Promise.resolve(null);
    return commerce.exclusive(async () => {
      assertCurrent();
      context.migrate?.();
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
          return classifyWriteFailure(err);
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
