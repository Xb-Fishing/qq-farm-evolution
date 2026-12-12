const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { socketIdentity, descriptorFor, connectSession } = require('./session-connection');

const { processStarttime, processIsLive, lockIsHeld, bindingIdentity, secureDirectory, pathsFor,
  privateJson, atomicJson, sourceCommit } = require('./session-records');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function ensureSession({ dataDir, account, sourceRoot, logDir,
  startupTimeoutMs = require('./session-timeouts').SESSION_HOST_START_TIMEOUT_MS }) {
  if (!Number.isSafeInteger(startupTimeoutMs) || startupTimeoutMs < 1 || startupTimeoutMs > 180000) throw new Error('Invalid host startup deadline');
  if (process.platform !== 'linux') throw new Error('Persistent sessions require Linux process identity');
  const paths = pathsFor(dataDir, account.id);
  secureDirectory(paths.directory); secureDirectory(paths.socketRoot);
  let found = await connectSession(dataDir, account);
  if (found.state === 'present') return found;
  if (found.state === 'stale' && processIsLive(found.descriptor?.pid, found.descriptor?.starttime))
    throw new Error('Previous account session must be closed before reauthorization');
  if (found.state === 'unknown') throw new Error('Existing account session could not be verified');
  require('./session-handoff-barrier').assertSessionCreationAllowed(dataDir);
  const admitted = require('./session-contract').resolveBusinessTarget({ runtimeRoot: sourceRoot, dataDir });
  // A kernel lock stays held by the host throughout its lifetime. Never unlink
  // the lock; stale descriptor/socket cleanup belongs to its exclusive holder.
  let fd;
  try {
    fd = fs.openSync(paths.lock, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) || stat.uid !== process.getuid()) throw new Error('Invalid session lock');
  } finally { if (fd !== undefined) fs.closeSync(fd); }
  const bootstrap = path.join(paths.directory, `bootstrap-${crypto.randomUUID()}.json`);
  const output = secureDirectory(logDir || path.join(dataDir, 'logs', 'session-hosts'));
  const expiresAt = Date.now() + startupTimeoutMs;
  atomicJson(bootstrap, { version: 1, account, sourceRoot, sourceCommit: admitted.commit, sourceFingerprint: admitted.sourceFingerprint, dataDir: path.resolve(dataDir),
    hostId: crypto.randomUUID(), capability: crypto.randomBytes(32).toString('hex'), paths,
    managerPid: process.pid, managerStarttime: processStarttime(process.pid), expiresAt });
  let child;
  try {
    fd = fs.openSync(path.join(output, `${path.basename(paths.descriptor, '.json')}.log`), fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
    try {
      child = spawn('/usr/bin/flock', ['-n', '-E', '73', '-F', paths.lock, process.execPath, path.join(sourceRoot, 'core/src/runtime/session-host.js')], {
        cwd: path.join(sourceRoot, 'core'), detached: true, stdio: ['ignore', fd, fd],
        env: { ...process.env, FARM_DATA_DIR: path.resolve(dataDir), FARM_SESSION_BOOTSTRAP: bootstrap,
          FARM_ACCOUNT_ID: String(account.id), FARM_SESSION_ROLE: 'host', FARM_SESSION_BUSINESS: '' },
      });
    } finally { fs.closeSync(fd); fd = undefined; }
    let launchError = false; child.once('error', () => { launchError = true; }); child.unref();
    while (Date.now() < expiresAt) {
      await delay(Math.min(50, Math.max(1, expiresAt - Date.now())));
      const remaining = Math.max(1, expiresAt - Date.now());
      found = await connectSession(dataDir, account, { connectTimeoutMs: Math.min(5000, remaining), handshakeTimeoutMs: Math.min(5000, remaining) });
      if (found.state === 'present') return found;
      if (launchError || (child.exitCode !== null && child.exitCode !== 73)) break;
    }
    // An unknown startup result never authorizes releasing the live host lock
    // or replaying operations. A later caller must authenticate the same host.
    throw Object.assign(new Error('Account session host did not become ready'), {
      code: Date.now() >= expiresAt ? 'SESSION_HOST_START_TIMEOUT' : 'SESSION_HOST_START_FAILED',
    });
  } finally {
    try { fs.unlinkSync(bootstrap); } catch {}
  }
}
module.exports = { processStarttime, processIsLive, lockIsHeld, bindingIdentity, secureDirectory, pathsFor, privateJson,
  atomicJson, sourceCommit, socketIdentity, descriptorFor, connectSession, ensureSession };
