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

async function open(socket, timeout, shortLink, checkCurrent) {
  const chunks = [];
  let data = Buffer.alloc(0);
  let pendingBytes = 0;
  let ended = false;
  let failure;
  let wake;
  let inspectReply;
  let replyError;
  let statusEnd;
  let bodyStart;
  let contentLength;
  const closed = new Promise(resolve => {
    const stop = error => {
      if (failure) return;
      failure = error || interrupted();
      inspectReply?.();
      wake?.();
      resolve();
    };
    socket.once('end', () => {
      if (!failure) ended = true;
      stop();
    });
    socket.once('close', () => stop());
    socket.on('error', stop);
  });
  socket.on('data', bytes => {
    if (failure) return;
    chunks.push(bytes);
    pendingBytes += bytes.length;
    inspectReply?.();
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
      pendingBytes = 0;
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

  function completeReply() {
    if (replyError) throw replyError;
    if (statusEnd === undefined) {
      collect();
      const end = data.indexOf('\r\n');
      if (end < 0) return false;
      statusEnd = end;
      const match = /^HTTP\/1\.[01] ([1-5]\d{2})(?:[ \t][^\r\n]*)?$/.exec(data.toString('latin1', 0, end));
      if (!match) throw interrupted();
      const status = Number(match[1]);
      if (status < 200 || status >= 300) throw Object.assign(interrupted(), { [responseStatus]: status });
    }
    if (bodyStart === undefined) {
      collect();
      const end = data.indexOf('\r\n\r\n', statusEnd);
      if (end < 0) return false;
      const headers = data.toString('latin1', statusEnd + 2, end);
      for (const line of headers ? headers.split('\r\n') : []) {
        const field = /^([!#$%&'*+.^_`|~0-9a-z-]+):[ \t]*([^\r\n]*?)[ \t]*$/i.exec(line);
        if (!field) throw interrupted();
        const name = field[1].toLowerCase();
        if (name === 'transfer-encoding') throw interrupted();
        if (name !== 'content-length') continue;
        if (contentLength !== undefined || !/^\d+$/.test(field[2])) throw interrupted();
        contentLength = Number(field[2]);
        if (!Number.isSafeInteger(contentLength)) throw interrupted();
      }
      bodyStart = end + 4;
    }
    if (contentLength === undefined) return ended;
    const received = data.length + pendingBytes - bodyStart;
    if (received > contentLength) throw interrupted();
    return received === contentLength;
  }

  // A complete response received after submission can arrive before the
  // write callback. A partial response cannot make a failed write succeed.
  function watchReply(resolve, reject) {
    inspectReply = () => {
      try {
        if (completeReply()) {
          inspectReply = null;
          resolve();
        } else if (failure) {
          throw failure;
        }
      } catch (error) {
        replyError = error;
        inspectReply = null;
        reject(error);
      }
    };
  }
  async function readReply() {
    checkCurrent();
    await waitUntil(completeReply);
    checkCurrent();
    collect();
    if (contentLength !== undefined && data.length - bodyStart !== contentLength) throw interrupted();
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
      const link = await open(socket, timeout, kind === 'short', checkCurrent);
      checkCurrent();
      const write = (bytes, submit) => {
        checkCurrent();
        if (submitted) throw interrupted();
        const shortRequest = submit && kind === 'short';
        link.checkOpen(shortRequest);
        if (submit) submitted = true;
        return within(new Promise((resolve, reject) => {
          if (shortRequest) link.watchReply(resolve, reject);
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
