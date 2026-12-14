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
    const release = () => {
      if (released) return;
      released = true;
      clearTimeout(timer);
      if (!ready) reject(Object.assign(new Error('微信扫码会话注册失败，请检查网络后重新获取二维码'), {
        wxStage: 'qr_registration',
      }));
      if (socket && socket.readyState !== WebSocket.CLOSED) socket.terminate();
    };
    const timer = setTimeout(release, timeoutMs);
    try {
      socket = connect(SESSION_REGISTRY);
      socket.on('error', release);
      socket.once('close', release);
      socket.once('open', () => {
        if (released) return;
        try {
          sent = true;
          socket.ping(JSON.stringify({ guid, type: 2 }));
        } catch {
          release();
        }
      });
      socket.once('pong', () => {
        if (released || !sent) return release();
        clearTimeout(timer);
        ready = true;
        resolve({ guid, release, active: () => !released && socket.readyState === WebSocket.OPEN });
      });
    } catch {
      release();
    }
  });
}

module.exports = { registerQrSession };
