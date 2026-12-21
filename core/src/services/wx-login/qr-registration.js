'use strict';

const { randomBytes } = require('node:crypto');
const WebSocket = require('ws');

const SESSION_REGISTRY = 'wss://yybadaccessuse.3g.qq.com/pcyyb/subscribe';

// A registration belongs to one QR flow, from creation through the callback.
// The first pong acknowledges the request. It is not the end of the session.
function registerQrSession({ connect = url => new WebSocket(url, {
  perMessageDeflate: false,
  handshakeTimeout: 10000,
  maxPayload: 8192,
}), timeoutMs = 12000 } = {}) {
  const guid = randomBytes(16).toString('hex');
  return new Promise((resolve, reject) => {
    let socket;
    let sent = false;
    let ready = false;
    let released = false;
    let pending;
    const frame = JSON.stringify({ guid, type: 2 });
    const active = () => !released && socket.readyState === WebSocket.OPEN;
    const disconnected = () => Object.assign(new Error('微信扫码连接未响应，请刷新二维码后重新扫码'), {
      wxStage: 'qr_registration',
    });
    const release = () => {
      if (released) return;
      released = true;
      clearTimeout(timer);
      pending?.(false);
      if (!ready) reject(Object.assign(new Error('微信扫码会话注册失败，请检查网络后重新获取二维码'), {
        wxStage: 'qr_registration',
      }));
      if (socket && socket.readyState !== WebSocket.CLOSED) socket.terminate();
    };
    const timer = setTimeout(release, timeoutMs);
    // The initial acknowledgement predates the time spent scanning. Check
    // the same socket once more before consuming the single-use callback.
    const check = () => new Promise((accept, fail) => {
      if (!active() || pending) return fail(disconnected());
      const deadline = setTimeout(release, Math.min(timeoutMs, 5000));
      pending = ok => {
        clearTimeout(deadline);
        pending = null;
        if (ok && active()) accept();
        else fail(disconnected());
      };
      try { socket.ping(frame); } catch { release(); }
    });
    try {
      socket = connect(SESSION_REGISTRY);
      socket.on('error', release);
      socket.once('close', release);
      socket.once('open', () => {
        if (released) return;
        try {
          sent = true;
          socket.ping(frame);
        } catch {
          release();
        }
      });
      socket.on('pong', () => {
        if (released || !sent) return release();
        if (ready) return pending?.(true);
        clearTimeout(timer);
        ready = true;
        resolve({ guid, release, active, check });
      });
    } catch {
      release();
    }
  });
}

module.exports = { registerQrSession };
