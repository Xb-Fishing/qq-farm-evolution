'use strict';

const { randomUUID } = require('node:crypto');
const { requestParent, PREFLIGHT_REASONS } = require('./wx-update-preflight');

function supportsWxRestart(provider) {
  return typeof provider?.prepareWxRestart === 'function' && typeof provider?.validateWxRestart === 'function';
}

// Only the manager that owns the current game connections can authorize a stop.
// Each channel belongs to one process identity, target and single-use nonce.
function bindWxRestartIpc(child, expected, { provider, isCurrent, onDeferred }) {
  let active = true;
  let nonce = '';
  let prepared;
  let validating = false;
  function current() {
    try { return active && child.connected === true && isCurrent() === true; }
    catch { return false; }
  }
  function cancel() {
    if (!active) return;
    active = false;
    child.off('message', receive);
    child.off('disconnect', cancel);
    child.off('exit', cancel);
    child.off('error', cancel);
    if (nonce) {
      try { Promise.resolve(provider.cancelWxRestart?.({ ...expected, nonce })).catch(() => {}); }
      catch { /* Helper cleanup also releases its own barrier. */ }
    }
  }
  async function receive(message) {
    if (!message || message.targetCommit !== expected.targetCommit || message.oldPid !== expected.oldPid
      || message.oldStartTicks !== expected.oldStartTicks || !/^[a-z0-9-]{16,128}$/i.test(message.nonce || '')) return;
    if (message.type === 'wx_restart_cancel' && message.nonce === nonce) return cancel();
    if (message.type !== 'wx_restart_request' || typeof message.requestId !== 'string'
      || !message.requestId || message.requestId.length > 128) return;
    const reply = { type: 'wx_restart_response', action: message.action, requestId: message.requestId,
      targetCommit: expected.targetCommit, nonce: message.nonce, ok: false, reasonCode: 'rejected' };
    try {
      if (!current()) throw new Error('stale_application');
      if (message.action === 'prepare' && !nonce) {
        nonce = message.nonce;
        const result = await provider.prepareWxRestart({ ...expected, nonce, guard: current });
        if (current() && result?.ok === true && result.handoff) {
          prepared = result.handoff;
          Object.assign(reply, { ok: true, handoff: prepared });
        } else if (Object.hasOwn(PREFLIGHT_REASONS, result?.reasonCode)) reply.reasonCode = result.reasonCode;
      } else if (message.action === 'validate' && message.nonce === nonce && prepared && !validating
        && JSON.stringify(message.handoff) === JSON.stringify(prepared)) {
        validating = true;
        reply.ok = await provider.validateWxRestart(prepared) === true && current();
      }
    } catch (error) {
      if (Object.hasOwn(PREFLIGHT_REASONS, error?.wxUpdateReason)) reply.reasonCode = error.wxUpdateReason;
    }
    if (!reply.ok && current()) {
      try { onDeferred?.(PREFLIGHT_REASONS[reply.reasonCode]); } catch { /* Never authorize on a failed write. */ }
    }
    if (!reply.ok && message.nonce === nonce) cancel();
    if (child.connected) {
      try { child.send(reply, error => { if (error) cancel(); }); }
      catch { cancel(); }
    }
  }
  child.once('exit', cancel);
  child.once('disconnect', cancel);
  child.once('error', cancel);
  child.on('message', receive);
  return cancel;
}

// The detached update worker owns no accounts. It relays just this transaction,
// with separate request IDs on each IPC hop. No handoff data enters update JSON.
function relayWxRestartIpc(helper, expected, parent = process) {
  const send = (action, nonce, extra) => requestParent(parent, {
    ...expected, type: 'wx_restart_request', action, nonce, requestId: randomUUID(), ...extra,
  });
  return bindWxRestartIpc(helper, expected, {
    isCurrent: () => parent.connected === true,
    provider: {
      prepareWxRestart: ({ nonce }) => send('prepare', nonce),
      validateWxRestart: async handoff => (await send('validate', handoff.nonce, { handoff })).ok,
      cancelWxRestart: ({ nonce }) => {
        if (parent.connected) parent.send({ ...expected, type: 'wx_restart_cancel', nonce }, () => {});
      },
    },
  });
}

module.exports = { bindWxRestartIpc, relayWxRestartIpc, supportsWxRestart };
