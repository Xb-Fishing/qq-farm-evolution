'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { getDataFile } = require('../config/runtime-paths');
const { getAccounts } = require('../models/store');
const { writeJsonFileAtomic } = require('./json-db');

const DAY_MS = 86_400_000;
const BEIJING_OFFSET_MS = 8 * 3_600_000;
const START_WINDOW_MS = 60_000;
const RUN_DEADLINE_MS = 5 * 60_000;
const DEFAULT_SETTINGS = { enabled: false, time: '08:00' };
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const FINAL_STATUSES = new Set(['success', 'partial', 'skipped', 'failed', 'unknown']);

function hash(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function valueOf(value) {
  const text = String(value || '').trim();
  return text === '0' ? '' : text;
}

function lookupAccount(accountId) {
  return getAccounts().accounts.find(account => String(account.id) === String(accountId));
}

function identity(account) {
  const platform = String(account.platform || 'qq').trim().toLowerCase();
  const lifetime = hash(JSON.stringify([String(account.id), account.username || account.ownerId || account.userId || '',
    platform, account.createdAt || 'legacy']));
  const fields = [account.gid, account.openId || account.open_id, platform === 'wx' ? account.wxid : account.qq || account.uin];
  const subjects = fields.map(value => valueOf(value) ? hash(valueOf(value)) : '');
  const credential = valueOf(account.credentialGeneration);
  const legacyCode = valueOf(account.code);
  return { lifetime, subjects, credential: credential ? hash(credential) : '', legacyCode: legacyCode ? hash(legacyCode) : '' };
}

function matchesIdentity(saved, current) {
  if (saved?.lifetime !== current.lifetime || !Array.isArray(saved.subjects) || saved.subjects.length !== current.subjects.length) return false;
  if (!saved.subjects.every((subject, index) => !subject || subject === current.subjects[index])) return false;
  if (saved.subjects[0]) return true;
  // An account saved before its first confirmed GID can only acquire one from the same authorization.
  if (saved.credential) return saved.credential === current.credential;
  if (saved.legacyCode) return saved.legacyCode === current.legacyCode;
  return !current.credential && !current.legacyCode && !current.subjects[0];
}

function accountFiles(accountId, owner) {
  const root = getDataFile('scheduled-ripen');
  return {
    settings: path.join(root, `${hash(accountId)}.json`),
    runs: path.join(root, owner.lifetime),
  };
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function mkdirPrivate(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
}

function recordOnce(file, data) {
  mkdirPrivate(path.dirname(file));
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(data));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // A link publishes the complete record exactly once across workers and managers.
    fs.linkSync(temp, file);
    if (process.platform !== 'win32') {
      const directory = fs.openSync(path.dirname(file), 'r');
      try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
    }
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function midnight(now) {
  return Math.floor((now + BEIJING_OFFSET_MS) / DAY_MS) * DAY_MS - BEIJING_OFFSET_MS;
}

function dayKey(now) {
  return new Date(now + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}

function readSettings(account) {
  const owner = identity(account);
  const files = accountFiles(account.id, owner);
  const saved = readJson(files.settings);
  const settings = matchesIdentity(saved?.owner, owner) && typeof saved.enabled === 'boolean'
    && typeof saved.time === 'string' && TIME.test(saved.time) && typeof saved.revision === 'string'
    && Number.isSafeInteger(saved.savedAt) ? saved : null;
  return { owner, files, settings };
}

function occurrenceToday(settings, now) {
  const [, hour, minute] = TIME.exec(settings.time);
  return midnight(now) + (Number(hour) * 60 + Number(minute)) * 60_000;
}

function nextOccurrence(files, settings, now) {
  if (!settings?.enabled) return null;
  let runAt = occurrenceToday(settings, now);
  if (runAt < settings.savedAt || runAt < now) runAt += DAY_MS;
  while (fs.existsSync(path.join(files.runs, `${dayKey(runAt)}.claim.json`))) runAt += DAY_MS;
  return runAt;
}

function latestRun(files, owner, now) {
  let entries;
  try { entries = fs.readdirSync(files.runs); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const dates = entries.filter(name => name.endsWith('.claim.json')).map(name => name.slice(0, -11))
    .filter(date => DATE.test(date)).sort().reverse();
  for (const date of dates) {
    const started = readJson(path.join(files.runs, `${date}.claim.json`));
    if (!started || !matchesIdentity(started.owner, owner)) continue;
    const result = readJson(path.join(files.runs, `${date}.result.json`));
    if (result && result.claimId === started.claimId && FINAL_STATUSES.has(result.status)) {
      return { startedAt: started.startedAt, status: result.status, message: result.message };
    }
    return now < started.startedAt + RUN_DEADLINE_MS
      ? { startedAt: started.startedAt, status: 'running', message: '已开始检查。' }
      : { startedAt: started.startedAt, status: 'unknown', message: '本次检查结果未确认，当日不会重跑。' };
  }
  return null;
}

function settingsDto(account, now) {
  const { owner, files, settings } = readSettings(account);
  return {
    enabled: settings?.enabled ?? DEFAULT_SETTINGS.enabled,
    time: settings?.time ?? DEFAULT_SETTINGS.time,
    nextRunAt: nextOccurrence(files, settings, now),
    lastRun: latestRun(files, owner, now),
  };
}

function getSettings(accountId, now = Date.now()) {
  const account = lookupAccount(accountId);
  return account ? settingsDto(account, now) : null;
}

function saveSettings(accountId, candidate, now = Date.now()) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate) || Object.keys(candidate).length !== 2
    || !Object.hasOwn(candidate, 'enabled') || typeof candidate.enabled !== 'boolean'
    || !Object.hasOwn(candidate, 'time') || typeof candidate.time !== 'string' || !TIME.test(candidate.time)) {
    throw Object.assign(new Error('请选择有效的北京时间（HH:mm）和启用状态。'), { code: 'SCHEDULED_RIPEN_INVALID' });
  }
  const account = lookupAccount(accountId);
  if (!account) return null;
  const { owner, files, settings } = readSettings(account);
  const { enabled, time } = candidate;
  if (!settings || settings.enabled !== enabled || settings.time !== time) {
    mkdirPrivate(path.dirname(files.settings));
    writeJsonFileAtomic(files.settings, { enabled, time, owner, revision: randomUUID(), savedAt: now });
  }
  return settingsDto(account, now);
}

function canRun(account) {
  return !!account && account.autoLogin !== false && /^[1-9]\d*$/.test(valueOf(account.gid));
}

function getPlan(accountId, now = Date.now()) {
  const account = lookupAccount(accountId);
  // Login-ready may arm the clock before the manager has persisted the game's GID.
  // Only claiming and running the occurrence require the confirmed identity.
  if (!account || account.autoLogin === false) return null;
  const { files, settings } = readSettings(account);
  const runAt = nextOccurrence(files, settings, now);
  return runAt === null ? null : { revision: settings.revision, runAt };
}

function claim(accountId, revision, targetMs, now = Date.now()) {
  if (!Number.isSafeInteger(targetMs) || targetMs > now || now >= targetMs + START_WINDOW_MS) return null;
  const account = lookupAccount(accountId);
  if (!canRun(account)) return null;
  const { owner, files, settings } = readSettings(account);
  if (!settings?.enabled || settings.revision !== revision || targetMs < settings.savedAt
    || occurrenceToday(settings, now) !== targetMs) return null;
  const handle = { accountId: String(account.id), owner, claimId: randomUUID(), revision, runAt: targetMs, startedAt: now,
    gid: valueOf(account.gid), generation: account.sessionGeneration || '', credentialGeneration: account.credentialGeneration || '' };
  const file = path.join(files.runs, `${dayKey(handle.runAt)}.claim.json`);
  return recordOnce(file, handle) ? handle : null;
}

function claimFiles(handle, account) {
  if (!handle || !Number.isSafeInteger(handle.runAt) || !Number.isSafeInteger(handle.startedAt) || typeof handle.claimId !== 'string') return null;
  const owner = identity(account);
  if (!matchesIdentity(handle.owner, owner)) return null;
  const files = accountFiles(account.id, owner);
  const date = dayKey(handle.runAt);
  const record = readJson(path.join(files.runs, `${date}.claim.json`));
  return record?.claimId === handle.claimId ? { record, result: path.join(files.runs, `${date}.result.json`) } : null;
}

function isClaimCurrent(handle, now = Date.now(), liveGid) {
  if (!handle || now >= handle.startedAt + RUN_DEADLINE_MS || now < handle.startedAt) return false;
  const account = lookupAccount(handle.accountId);
  if (!canRun(account) || valueOf(account.gid) !== handle.gid || (liveGid !== undefined && valueOf(liveGid) !== handle.gid)
    || (account.sessionGeneration || '') !== handle.generation || (account.credentialGeneration || '') !== handle.credentialGeneration) return false;
  const active = readSettings(account).settings;
  if (!active?.enabled || active.revision !== handle.revision) return false;
  const files = claimFiles(handle, account);
  return !!files && files.record.revision === handle.revision && !fs.existsSync(files.result);
}

function finish(handle, { status, message } = {}, now = Date.now()) {
  if (!handle || !FINAL_STATUSES.has(status) || typeof message !== 'string' || now < handle.startedAt) return false;
  const account = lookupAccount(handle.accountId);
  const files = account && claimFiles(handle, account);
  if (!files) return false;
  const result = { claimId: handle.claimId, status, message: message.trim().slice(0, 200) };
  if (recordOnce(files.result, result)) return true;
  const previous = readJson(files.result);
  return previous?.claimId === result.claimId && previous.status === status && previous.message === result.message;
}

module.exports = { getPlan, claim, isClaimCurrent, finish, getSettings, saveSettings };
