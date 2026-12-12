'use strict';

// Session identity and files are usable before any RPC, host launch or update.
// Importing these helpers must never initiate the handoff they are checking.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');

const { processStarttime, activeStarttime, aliveNonZombie } = require('./process-inspection');

function processIsLive(pid, starttime) {
  return starttime === undefined ? Boolean(activeStarttime(pid)) : aliveNonZombie(pid, starttime);
}
function lockIsHeld(file) {
  try {
    const inode = fs.statSync(file, { bigint: true }).ino.toString();
    return fs.readFileSync('/proc/locks', 'utf8').split('\n').some(line => {
      const columns = line.trim().split(/\s+/);
      return columns[1] === 'FLOCK' && columns[3] === 'WRITE' && columns[5]?.endsWith(`:${inode}`)
        && processIsLive(Number(columns[4]));
    });
  } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
function bindingIdentity(account) {
  return hash(JSON.stringify([String(account.id), account.username || String(account.ownerId || account.userId || ''), account.platform || '',
    account.wxid || '', account.sessionGeneration || '']));
}
function secureDirectory(directory, create = true) {
  const absolute = path.resolve(directory);
  let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat;
    try { stat = fs.lstatSync(current); }
    catch (error) {
      if (error.code !== 'ENOENT' || !create) throw error;
      try { fs.mkdirSync(current, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      stat = fs.lstatSync(current);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Private session directory unavailable');
  }
  const stat = fs.lstatSync(absolute);
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(absolute) !== absolute
    || (typeof process.getuid === 'function' && stat.uid !== process.getuid()) || (stat.mode & 0o077))
    throw new Error('Private session directory unavailable');
  return absolute;
}
function pathsFor(dataDir, accountId) {
  const key = hash(accountId).slice(0, 24);
  const directory = path.join(path.resolve(dataDir), 'persistent-sessions');
  const tag = `qfs-${hash(`${process.getuid?.() || 0}:${path.resolve(dataDir)}`).slice(0, 20)}`;
  let socketRoot = path.join(os.tmpdir(), tag);
  if (Buffer.byteLength(path.join(socketRoot, `${key}.sock`)) > 100) socketRoot = path.join('/tmp', tag);
  return { directory, socketRoot, descriptor: path.join(directory, `${key}.json`),
    lock: path.join(directory, `${key}.lock`), socketPath: path.join(socketRoot, `${key}.sock`) };
}
function privateJson(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) || stat.size > 1024 * 1024
      || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) throw new Error('Invalid private session record');
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally { fs.closeSync(fd); }
}
function atomicJson(file, value) {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  let fd;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600); fs.writeFileSync(fd, JSON.stringify(value)); fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined; fs.renameSync(temporary, file);
  } finally { if (fd !== undefined) fs.closeSync(fd); try { fs.unlinkSync(temporary); } catch {} }
}
function sourceCommit(root) {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', timeout: 10000,
    stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function pinnedSessionRoots(dataDir) {
  const roots = new Set(); const directory = path.join(dataDir, 'persistent-sessions');
  try {
    secureDirectory(directory, false);
    for (const name of fs.readdirSync(directory)) {
      if (!/^[a-f0-9]{24}\.json$/.test(name)) continue;
      let value;
      try { value = privateJson(path.join(directory, name)); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (!value.pid || !value.starttime || !processIsLive(value.pid, value.starttime)) continue;
      if (value.businessRoots !== undefined && !Array.isArray(value.businessRoots))
        throw new Error('Invalid session business roots');
      for (const root of [value.sourceRoot, ...(value.businessRoots || [])]) {
        if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error('Invalid session root');
        roots.add(path.resolve(root));
      }
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return roots;
}

module.exports = { processStarttime, processIsLive, lockIsHeld, bindingIdentity, secureDirectory, pathsFor,
  privateJson, atomicJson, sourceCommit, pinnedSessionRoots };
