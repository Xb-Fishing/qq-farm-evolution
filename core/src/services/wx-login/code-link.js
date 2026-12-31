'use strict';

const net = require('node:net');
const responseStatus = Symbol('responseStatus');
const { mayTryAnotherAddress } = require('./transient-read');

const timeoutError = () => Object.assign(new Error('微信登录连接超时'), { code: 'ETIMEDOUT' });
const interrupted = () => Object.assign(new Error('微信登录连接中断'), { code: 'ECONNRESET' });

async function within(wait, timeout) {
  let timer;
  try {
    return await Promise.race([wait, new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(timeoutError()), timeout);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function open(socket, timeout, shortLink) {
  const chunks = [];
  let data = Buffer.alloc(0);
  let ended = false;
  let failure;
  let wake;
  let inspectStatus;
  let replyError;
  const closed = new Promise(resolve => {
    const stop = error => {
      if (failure) return;
      failure = error || interrupted();
      wake?.();
      resolve();
    };
    socket.once('end', () => { if (!failure) ended = true; stop(); });
    socket.once('close', () => stop());
    socket.on('error', stop);
  });
  socket.on('data', bytes => {
    if (failure) return;
    chunks.push(bytes);
    inspectStatus?.();
    wake?.();
  });
  const connected = new Promise(resolve => socket.once('connect', resolve));
  await within(Promise.race([connected, closed]), timeout);
  function checkOpen(beforeRequest = false) {
    if (beforeRequest && (chunks.length || data.length)) throw new Error('微信取码请求前已收到数据');
    if (failure) throw failure;
  }
  checkOpen(shortLink);

  function collect() {
    if (chunks.length) {
      data = Buffer.concat([data, ...chunks]);
      chunks.length = 0;
    }
  }
  async function waitUntil(ready) {
    const deadline = Date.now() + timeout;
    while (!ready()) {
      checkOpen();
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw timeoutError();
      await within(new Promise(resolve => { wake = resolve; }), remaining);
      wake = null;
    }
  }
  async function take() {
    await waitUntil(() => {
      collect();
      return data.length >= 5 && data.length >= 5 + data.readUInt16BE(3);
    });
    const size = data.readUInt16BE(3) + 5;
    const record = { type: data[0], body: data.subarray(5, size) };
    data = data.subarray(size);
    return record;
  }

  // Observe only bytes received after submission starts. The peer can send a
  // complete refusal before the write callback fails, or without a callback.
  function watchReply(reject) {
    inspectStatus = () => {
      collect();
      const end = data.indexOf('\r\n');
      if (end < 0) return;
      inspectStatus = null;
      const match = /^HTTP\/1\.[01] ([1-5]\d{2})(?:[ \t][^\r\n]*)?$/.exec(data.toString('latin1', 0, end));
      const status = Number(match?.[1]);
      if (!match) replyError = interrupted();
      else if (status < 200 || status >= 300) replyError = Object.assign(interrupted(), { [responseStatus]: status });
      if (replyError) reject(replyError);
    };
  }
  async function readReply() {
    await waitUntil(() => {
      if (replyError) throw replyError;
      return ended && !inspectStatus;
    });
    collect();
    return data;
  }
  return { take, readReply, checkOpen, watchReply };
}

function linkFailure(kind, submitted, cause) {
  const wxStage = kind === 'long' ? (submitted ? 'manual_auth' : 'long_link')
    : (submitted ? 'code_exchange' : 'short_link');
  const status = cause?.[responseStatus];
  const httpStatus = wxStage === 'code_exchange' && Number.isInteger(status) && status >= 100 && status < 600
    && (status < 200 || status >= 300) ? status : null;
  const wxFailure = httpStatus ? 'http_status' : cause?.code === 'ETIMEDOUT' ? 'timeout'
    : submitted ? 'unconfirmed' : 'network';
  return Object.assign(new Error('微信取码连接未完成'), { wxStage, wxFailure, httpStatus });
}

// Only a transient failure before submission permits another address. From the
// first credential-bearing write onward even a failed write has an unknown outcome.
async function withTargets(kind, targets, checkCurrent, operation, {
  connect = options => net.createConnection(options), timeout = kind === 'long' ? 5000 : 8000,
} = {}) {
  let last;
  for (const { ip, port } of targets) {
    checkCurrent();
    let socket;
    let submitted = false;
    try {
      socket = connect({ host: ip, port });
      const link = await open(socket, timeout, kind === 'short');
      checkCurrent();
      const write = (bytes, submit) => {
        checkCurrent();
        if (submitted) throw interrupted();
        const shortRequest = submit && kind === 'short';
        link.checkOpen(shortRequest);
        if (submit) submitted = true;
        return within(new Promise((resolve, reject) => {
          if (shortRequest) link.watchReply(reject);
          socket.write(bytes, error => error ? reject(error) : resolve());
        }), timeout);
      };
      const result = await operation({
        send: bytes => write(bytes, false), submit: bytes => write(bytes, true),
        take: link.take, readReply: link.readReply,
      });
      checkCurrent();
      return result;
    } catch (error) {
      checkCurrent();
      if (submitted && kind === 'long' && error?.manualAuthRejected === true) {
        const wxCode = error.wxCode;
        if ([40188, 40030, 42007].includes(wxCode))
          throw Object.assign(new Error(`ManualAuth rejected: code=${wxCode}`), { wxCode });
        throw new Error('ManualAuth rejected');
      }
      last = linkFailure(kind, submitted, error);
      if (submitted || !mayTryAnotherAddress(error)) throw last;
    } finally {
      if (socket && !socket.destroyed) socket.destroy();
    }
  }
  throw last || linkFailure(kind, false);
}

module.exports = { withTargets };
