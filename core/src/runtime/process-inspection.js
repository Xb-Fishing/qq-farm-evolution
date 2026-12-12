'use strict';

// Read-only observations. Startup checks, recovery and session records must
// not load the CLI that can replace the process being inspected.
const fs = require('node:fs');

function validPid(pid) {
  if (typeof pid === 'string' && /^[1-9]\d*$/.test(pid)) pid = Number(pid);
  return Number.isSafeInteger(pid) && pid > 0;
}

function parseStat(stat) {
  // comm may contain parentheses or spaces. starttime is field 22 of stat.
  const close = stat.lastIndexOf(')');
  if (close < 0) return null;
  const fields = stat.slice(close + 1).trim().split(/\s+/);
  if (!/^[a-z]$/i.test(fields[0]) || !/^\d+$/.test(fields[19])) return null;
  const [, ppid, pgrp, , , tpgid] = fields.map(Number);
  if (![ppid, pgrp, tpgid].every(Number.isSafeInteger)) return null;
  return { state: fields[0], ppid, pgrp, tpgid, starttime: fields[19] };
}

function statOf(pid) {
  if (!validPid(pid)) return null;
  return parseStat(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
}

function readStat(pid) {
  try { return statOf(pid); } catch { return null; }
}

function processStarttime(pid) {
  return readStat(pid)?.starttime || '';
}

function activeStarttime(pid) {
  const info = readStat(pid);
  return info && !['Z', 'X'].includes(info.state) ? info.starttime : '';
}

// An unreadable process is different from a proven exit. Recovery may free a
// lock only when the original identity is positively known to be gone.
function processIdentity(pid, expectedStarttime) {
  if (!expectedStarttime) return 'unknown';
  try {
    const info = statOf(pid);
    if (!info) return 'unknown';
    return info.starttime === expectedStarttime && !['Z', 'X'].includes(info.state) ? 'alive' : 'gone';
  } catch (error) { return error.code === 'ENOENT' ? 'gone' : 'unknown'; }
}

function aliveNonZombie(pid, expectedStarttime) {
  return processIdentity(pid, expectedStarttime) === 'alive';
}

function collectProcesses() {
  const map = new Map();
  let entries;
  try { entries = fs.readdirSync('/proc'); } catch { return map; }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const info = readStat(Number(entry));
    if (info) map.set(Number(entry), info);
  }
  return map;
}

/** pid 的祖先链里是否包含 candidate（pane 归属判定：Bot 必须长在目标 pane 里）。 */
function isDescendantOf(pid, candidate, cache) {
  const table = cache || collectProcesses();
  const seen = new Set();
  let current = Number(pid);
  for (let depth = 0; current > 1 && !seen.has(current) && depth < 64; depth += 1) {
    if (current === Number(candidate)) return true;
    seen.add(current);
    const info = table.get(current);
    current = info ? info.ppid : 0;
  }
  return false;
}

/** adminPort 的 LISTEN socket inode 集合（/proc/net/tcp{,6}，0A=LISTEN）。 */
function listeningInodes(port) {
  const hexPort = port.toString(16).toUpperCase().padStart(4, '0');
  const inodes = new Set();
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of text.split('\n').slice(1)) {
      const columns = line.trim().split(/\s+/);
      if (columns.length < 10) continue;
      const localPort = String(columns[1] || '').split(':')[1];
      const inode = columns[9];
      if (localPort === hexPort && columns[3] === '0A' && /^\d+$/.test(inode)) inodes.add(inode);
    }
  }
  return inodes;
}

/** pid 是否真实持有 inodes 中的 socket（fd 符号链接 → socket:[inode]）。 */
function holdsSocket(pid, inodes) {
  if (!inodes.size || !validPid(pid)) return false;
  let fds;
  try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch { return false; }
  for (const fd of fds) {
    try {
      const link = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
      const match = /^socket:\[(\d+)\]$/.exec(link);
      if (match && inodes.has(match[1])) return true;
    } catch {}
  }
  return false;
}

module.exports = {
  parseStat, readStat, processStarttime, activeStarttime, processIdentity, aliveNonZombie,
  collectProcesses, isDescendantOf, listeningInodes, holdsSocket,
};
