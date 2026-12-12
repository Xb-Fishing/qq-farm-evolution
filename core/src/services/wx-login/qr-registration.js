'use strict';

const { randomBytes } = require('node:crypto');
const WebSocket = require('ws');

const SESSION_REGISTRY = 'wss://yybadaccessuse.3g.qq.com/pcyyb/subscribe';

// The registration belongs to a single QR flow. It never needs account cookies.
function registerQrSession({ connect = url => new WebSocket(url, {
  perMessageDeflate: false,
  handshakeTimeout: 10000,
  maxPayload: 8192,
}), timeoutMs = 12000 } = {}) {
  const guid = randomBytes(16).toString('hex');
  return new Promise((resolve, reject) => {
    let socket;
    let settled = false;
    let sent = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ok) resolve(guid);
      else reject(Object.assign(new Error('微信扫码会话注册失败，请检查网络后重新获取二维码'), {
        wxStage: 'qr_registration',
      }));
      if (socket && socket.readyState !== WebSocket.CLOSED) socket.terminate();
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    try {
      socket = connect(SESSION_REGISTRY);
      socket.on('error', () => finish(false));
      socket.once('close', () => finish(false));
      socket.once('open', () => {
        if (settled) return;
        try {
          sent = true;
          socket.ping(JSON.stringify({ guid, type: 2 }));
        } catch {
          finish(false);
        }
      });
      socket.once('pong', () => finish(sent));
    } catch {
      finish(false);
    }
  });
}

module.exports = { registerQrSession };
