'use strict';

// Attach only to a verified existing host. Proof collection must not need the
// host launcher, a new login, or release publication to read an existing session.
const fs = require('node:fs');
const path = require('node:path');
const { SessionRpcClient } = require('./session-rpc');
const { processStarttime, processIsLive, lockIsHeld, bindingIdentity, secureDirectory, pathsFor,
  privateJson, sourceCommit } = require('./session-records');

function socketIdentity(pid, starttime, socketPath) {
  if (!starttime || processStarttime(pid) !== starttime) return '';
  try {
    const stat = fs.lstatSync(socketPath);
    if (!stat.isSocket() || stat.isSymbolicLink() || (stat.mode & 0o077)
      || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) return '';
    const line = fs.readFileSync('/proc/net/unix', 'utf8').split('\n').map(row => row.trim().split(/\s+/))
      .find(columns => columns[7] === socketPath && columns[3] === '00010000' && columns[4] === '0001' && columns[5] === '01');
    if (!line || !/^\d+$/.test(line[6])) return '';
    const inode = line[6];
    const owns = fs.readdirSync(`/proc/${pid}/fd`).some(name => {
      try { return fs.readlinkSync(`/proc/${pid}/fd/${name}`) === `socket:[${inode}]`; } catch { return false; }
    });
    return owns && processStarttime(pid) === starttime ? inode : '';
  } catch { return ''; }
}
function descriptorFor(dataDir, account) {
  const paths = pathsFor(dataDir, account.id);
  let value;
  try {
    secureDirectory(paths.directory, false); secureDirectory(paths.socketRoot, false);
    value = privateJson(paths.descriptor);
    if (value.version !== 1 || value.accountId !== String(account.id) || value.socketPath !== paths.socketPath
      || value.binding !== bindingIdentity(account) || !/^[a-f0-9]{64}$/.test(value.capability || '')
      || !value.hostId || !value.starttime || !processIsLive(value.pid, value.starttime))
      return { state: 'stale', descriptor: value, paths };
    if (typeof value.sourceRoot !== 'string' || fs.realpathSync(value.sourceRoot) !== value.sourceRoot
      || !/^[a-f0-9]{64}$/.test(value.sourceFingerprint || '') || sourceCommit(value.sourceRoot) !== value.sourceCommit
      || require('../services/evolution-validation').logicSnapshot(value.sourceRoot).fingerprint !== value.sourceFingerprint)
      return { state: 'unknown', paths };
    const argv = fs.readFileSync(`/proc/${value.pid}/cmdline`, 'utf8').split('\0');
    if (argv[1] !== path.join(value.sourceRoot, 'core/src/runtime/session-host.js')) return { state: 'unknown', paths };
    if (!value.socketInode || socketIdentity(value.pid, value.starttime, value.socketPath) !== value.socketInode)
      return { state: 'unknown', paths };
    return { state: 'present', descriptor: value, paths };
  } catch (error) {
    if (error.code !== 'ENOENT' || value || lockIsHeld(paths.lock)) return { state: 'unknown', paths };
    return { state: 'absent', paths };
  }
}
async function connectSession(dataDir, account, options = {}) {
  const found = descriptorFor(dataDir, account);
  if (found.state !== 'present') return found;
  const client = new SessionRpcClient(found.descriptor, options);
  try {
    const hello = await client.connect(); const again = descriptorFor(dataDir, account);
    if (again.state !== 'present' || again.descriptor.hostId !== found.descriptor.hostId
      || again.descriptor.socketInode !== found.descriptor.socketInode) throw new Error('Session identity changed');
    return { ...found, client, hello };
  }
  catch { client.close(); return { ...found, state: 'unknown' }; }
}

module.exports = { socketIdentity, descriptorFor, connectSession };
