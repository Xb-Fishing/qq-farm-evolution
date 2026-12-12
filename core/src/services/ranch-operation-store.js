'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ranchDay } = require('./ranch-model');
const dailyEarnings = require('./ranch-daily-earnings');
const stealAudit = require('./ranch-steal-reconciliation');

function storageError(cause) {
  return Object.assign(new Error('牧场操作记录暂不可用，已停止新操作', { cause }), { code: 'RANCH_STORAGE_ERROR' });
}

// 只有最初读取文件不存在才表示首次使用。迁移、归档或换名失败不能丢弃已有回执。
function createRanchOperationStore({ file, now, owner, gifts, onSaved }) {
  function read() {
    let raw;
    try { raw = fs.readFileSync(file(), 'utf8'); }
    catch (failure) {
      if (failure.code === 'ENOENT') return { version: 1, quotes: [], lastOperation: null, lastObservedAt: 0 };
      throw storageError(failure);
    }
    try {
      const data = JSON.parse(raw);
      if (data.version !== 1 || !Array.isArray(data.quotes) || data.quotes.length > 30) throw new Error('invalid');
      const at = now();
      if (data.dailyEarnings?.version !== 2 || data.dailyEarnings.day !== ranchDay(at))
        dailyEarnings.collect(data, at, owner());
      const migratedGift = gifts.track(data);
      if (stealAudit.migrate(data) || migratedGift) save(data);
      return data;
    } catch (failure) { throw storageError(failure); }
  }

  function save(data) {
    try {
      gifts.track(data);
      dailyEarnings.collect(data, now(), owner());
      const target = file();
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const temporary = `${target}.${crypto.randomUUID()}.tmp`;
      const fd = fs.openSync(temporary, 'wx', 0o600);
      try {
        try {
          fs.writeFileSync(fd, JSON.stringify(data));
          fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        fs.renameSync(temporary, target);
      } catch (failure) {
        try { fs.rmSync(temporary, { force: true }); } catch { /* Keep the first write error. */ }
        throw failure;
      }
    } catch (failure) { throw storageError(failure); }
    onSaved(data);
  }

  return { read, save };
}

module.exports = { createRanchOperationStore };
