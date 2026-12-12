'use strict';

const fs = require('node:fs');
const RESTART_READY_TIMEOUT_MS = 180000;
const { processStarttime, aliveNonZombie, holdsSocket, listeningInodes } = require('../runtime/process-inspection');

// Thread/fork sessions reconnect. The manager must actually report all handed-off
// accounts online before its HTTP health check can be treated as game readiness.
// The helper creates and removes the nonce-scoped slot. The manager never creates
// it and writes only its own process identity, never an account or login code.
function createRestartReadiness(file, adminPort) {
  const slot = `${file}.ready`;
  fs.writeFileSync(slot, '', { flag: 'wx', mode: 0o600 });
  return {
    ready() {
      try {
        if (fs.existsSync(file)) return false;
        const { pid, starttime } = JSON.parse(fs.readFileSync(slot, 'utf8'));
        return Number.isSafeInteger(pid) && pid > 0 && !!starttime && aliveNonZombie(pid, starttime)
          && holdsSocket(pid, listeningInodes(adminPort));
      } catch { return false; }
    },
    cleanup() { fs.rmSync(slot, { force: true }); },
  };
}

function observeRestartReadiness(file, accounts, workers, timeoutMs = RESTART_READY_TIMEOUT_MS + 5000, intervalMs = 500) {
  if (!file || !accounts.length) return;
  const slot = `${file}.ready`;
  if (!fs.existsSync(slot)) return;
  const until = Date.now() + timeoutMs;
  let last = false;
  const timer = setInterval(() => {
    let fd;
    try {
      if (Date.now() >= until || !fs.existsSync(slot)) return clearInterval(timer);
      const online = accounts.every(id => workers[id]?.status?.connection?.connected === true);
      if (online === last) return;
      fd = fs.openSync(slot, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077)) return clearInterval(timer);
      fs.ftruncateSync(fd, 0);
      if (online) fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, starttime: processStarttime(process.pid) }));
      last = online;
    } catch { clearInterval(timer); }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

module.exports = { RESTART_READY_TIMEOUT_MS, createRestartReadiness, observeRestartReadiness };
