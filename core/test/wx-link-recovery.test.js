'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { withTargets } = require('../src/services/wx-login/code-link');

const targets = [{ ip: '192.0.2.1', port: 8080 }, { ip: '192.0.2.2', port: 443 }];
const response = Buffer.from('HTTP/1.0 200 OK\r\n\r\nexample');
const transportError = code => Object.assign(new Error('ManualAuth rejected: 192.0.2.1 fixture-private'), { code });

function fixture(onConnect, onWrite) {
  const sockets = [];
  const writes = [];
  let current = true;
  function connect({ host, port }) {
    const index = sockets.length;
    const socket = Object.assign(new EventEmitter(), { host, port, destroyed: false, destroys: 0 });
    sockets.push(socket);
    socket.destroy = () => {
      socket.destroys++;
      socket.destroyed = true;
      socket.emit('close');
    };
    socket.write = (bytes, callback) => {
      writes.push([index, bytes.toString()]);
      onWrite(socket, callback, index);
    };
    queueMicrotask(() => onConnect(socket, index));
    return socket;
  }
  function checkCurrent() {
    if (!current) throw Object.assign(new Error('cancelled'), { wxFailure: 'aborted' });
  }
  return {
    sockets, writes, cancel() { current = false; },
    run(kind, action) { return withTargets(kind, targets, checkCurrent, action, { connect, timeout: 20 }); },
    cleaned(count) {
      assert.equal(sockets.length, count);
      for (const [index, socket] of sockets.entries()) {
        assert.equal(socket.host, targets[index].ip);
        assert.equal(socket.port, targets[index].port);
        assert.equal(socket.destroys, 1);
      }
    },
  };
}

const connected = socket => socket.emit('connect');
async function short(link) {
  await link.submit(Buffer.from('exchange'));
  return link.readReply();
}
async function long(link) {
  await link.submit(Buffer.from('auth'));
  return link.take();
}

async function assertCompleteReply(f, expected, label) {
  let result;
  try {
    result = await f.run('short', short);
  } catch (error) {
    if (error.wxStage !== 'code_exchange' || error.wxFailure !== 'timeout' || error.httpStatus !== null) throw error;
    result = { failure: error.wxFailure };
  }
  assert.equal(f.writes.length, 1);
  f.cleaned(1);
  assert.deepEqual(result, expected, label);
}

test('短链按分片中的 Content-Length 接受完整正文，服务端不发 FIN 也完成', async () => {
  const head = 'HTTP/1.1 200 OK\r\ncOnTeNt-LeNgTh: 7\r\n\r\n';
  const f = fixture(connected, (socket, callback) => {
    socket.emit('data', Buffer.from(head.slice(0, -1)));
    callback();
    setImmediate(() => socket.emit('data', Buffer.from('\nexa')));
    setImmediate(() => socket.emit('data', Buffer.from('mple')));
  });
  await assertCompleteReply(f, Buffer.from(head + 'example'));
});

test('无长度的旧短链正文仍等正常关端', async () => {
  const f = fixture(connected, (socket, callback) => {
    socket.emit('data', response.subarray(0, -3));
    callback();
    setImmediate(() => {
      socket.emit('data', response.subarray(-3));
      socket.emit('end');
    });
  });
  assert.deepEqual(await f.run('short', short), response);
  f.cleaned(1);
});

test('短链完整回包可以先于写完成回调得到验证', async () => {
  const framed = Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 7\r\n\r\nexample');
  for (const callbackMode of ['missing', 'late-error']) {
    const f = fixture(connected, (socket, callback) => {
      socket.emit('data', framed.subarray(0, -2));
      setImmediate(() => {
        socket.emit('data', framed.subarray(-2));
        if (callbackMode === 'late-error') callback(transportError('ECONNRESET'));
      });
    });
    await assertCompleteReply(f, framed, callbackMode);
  }
});

test('短链提交后的截断与断流立即结束本次操作，即使写回调未返回', async () => {
  const f = fixture(connected, socket => {
    socket.emit('data', Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 7\r\n\r\nexa'));
    socket.emit('error', transportError('ECONNRESET'));
  });
  await assert.rejects(f.run('short', short), { wxStage: 'code_exchange', wxFailure: 'unconfirmed' });
  assert.equal(f.writes.length, 1);
  f.cleaned(1);
});

test('等待短链正文期间取消时，不把随后完整的回包交给调用方', async () => {
  const f = fixture(connected, (socket, callback) => {
    callback();
    setImmediate(() => {
      f.cancel();
      socket.emit('data', Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 7\r\n\r\nexample'));
    });
  });
  let received = 0;
  await assert.rejects(f.run('short', async link => {
    await short(link);
    received++;
  }), { wxFailure: 'aborted' });
  assert.equal(received, 0);
  assert.equal(f.writes.length, 1);
  f.cleaned(1);
});

test('短链截断、超长以及歧义或非法的正文框定均不进入解析', async () => {
  for (const [header, body] of [
    ['Content-Length: 8', 'example'], ['Content-Length: 6', 'example'],
    ['Content-Length: 7\r\ncontent-length: 7', 'example'],
    ['Content-Length: 7\r\nContent-Length: 3', 'example'],
    ['Content-Length: 7, 7', 'example'], ['Content-Length: +7', 'example'],
    ['Content-Length: 7e0', 'example'], ['Content-Length: 9007199254740992', 'example'],
    ['Content-Length: 7\r\nTransfer-Encoding: chunked', 'example'],
    ['Transfer-Encoding: chunked', '7\r\nexample\r\n0\r\n\r\n'],
    ['Content-Length : 7', 'example'],
  ]) {
    const f = fixture(connected, (socket, callback) => {
      socket.emit('data', Buffer.from(`HTTP/1.1 200 OK\r\n${header}\r\n\r\n${body}`));
      socket.emit('end');
      callback();
    });
    await assert.rejects(f.run('short', short), { wxStage: 'code_exchange', wxFailure: 'unconfirmed', httpStatus: null }, header);
    assert.equal(f.writes.length, 1);
    f.cleaned(1);
  }
});

test('超时后销毁未连接的套接字，迟到事件不影响下一地址或抢走早到的响应', async () => {
  const f = fixture((socket, index) => {
    if (index === 0) return;
    const first = f.sockets[0];
    assert.equal(first.destroyed, true);
    first.emit('connect');
    first.emit('error', transportError('ETIMEDOUT'));
    first.emit('data', Buffer.from('old'));
    first.emit('end');
    connected(socket);
  }, (socket, callback) => {
    socket.emit('data', response);
    socket.emit('end');
    callback();
  });
  assert.deepEqual(await f.run('short', short), response);
  assert.deepEqual(f.writes, [[1, 'exchange']]);
  f.cleaned(2);
});

test('提交前的握手中断可更换地址，分片和合并的响应按帧读取', async () => {
  const f = fixture(connected, (socket, callback, index) => {
    callback();
    if (index === 0) return socket.emit('close');
    if (f.writes.length !== 2) return;
    socket.emit('data', Buffer.from([22, 0, 0]));
    setImmediate(() => socket.emit('data', Buffer.from([0, 1, 65, 23, 0, 0, 0, 1, 66])));
  });
  const frame = await f.run('long', async link => {
    await link.send(Buffer.from('hello'));
    const hello = await link.take();
    assert.deepEqual(hello, { type: 22, body: Buffer.from('A') });
    return long(link);
  });
  assert.deepEqual(frame, { type: 23, body: Buffer.from('B') });
  assert.deepEqual(f.writes, [[0, 'hello'], [1, 'hello'], [1, 'auth']]);
  f.cleaned(2);
});

test('原生连接明确拒绝或证书错误不切换地址，连接超时和无路由仅用已有候选', async () => {
  for (const code of ['ECONNREFUSED', 'CERT_HAS_EXPIRED', 'ETIMEDOUT', 'ENETUNREACH']) {
    const f = fixture(socket => socket.emit('error', transportError(code)));
    await assert.rejects(f.run('short', short), {
      wxStage: 'short_link', wxFailure: code === 'ETIMEDOUT' ? 'timeout' : 'network',
    });
    assert.deepEqual(f.writes, []);
    f.cleaned(['ETIMEDOUT', 'ENETUNREACH'].includes(code) ? 2 : 1);
  }
});

test('已开始写入的凭据或取码请求在写失败、超时、断流和仅关闭时都不重发', async () => {
  for (const kind of ['long', 'short']) {
    for (const mode of ['write-error', 'write-timeout', 'read-timeout', 'reset', 'close', 'truncated']) {
      const f = fixture(connected, (socket, callback) => {
        if (mode === 'write-timeout') return;
        if (mode === 'write-error') return callback(transportError('ECONNRESET'));
        callback();
        if (mode === 'reset') socket.emit('error', transportError('ECONNRESET'));
        if (mode === 'close') socket.emit('close');
        if (mode === 'truncated') {
          socket.emit('data', Buffer.from([1]));
          socket.emit('end');
        }
      });
      await assert.rejects(f.run(kind, kind === 'long' ? long : short), error => {
        assert.equal(error.wxStage, kind === 'long' ? 'manual_auth' : 'code_exchange');
        assert.equal(error.wxFailure, mode.endsWith('timeout') ? 'timeout' : 'unconfirmed');
        assert.doesNotMatch(String(error) + JSON.stringify(error), /192\.0\.2|fixture-private|ManualAuth/);
        return true;
      });
      assert.equal(f.writes.length, 1);
      f.cleaned(1);
    }
  }
});

test('明确拒绝保留类型，HTTP 异常不取正文、不重发', async () => {
  for (const status of [302, 403, 503]) {
    const f = fixture(connected, (socket, callback) => {
      socket.emit('data', Buffer.from(`HTTP/1.1 ${status} Error\r\n\r\nfixture-private`));
      socket.emit('end');
      callback();
    });
    await assert.rejects(f.run('short', short), { wxStage: 'code_exchange', wxFailure: 'http_status', httpStatus: status });
    assert.equal(f.writes.length, 1);
    f.cleaned(1);
  }
  const f = fixture(connected, (_, callback) => callback());
  await assert.rejects(f.run('long', async link => {
    await link.submit(Buffer.from('auth'));
    throw Object.assign(new Error('fixture-private'), { manualAuthRejected: true });
  }), { message: 'ManualAuth rejected' });
  assert.equal(f.writes.length, 1);
  f.cleaned(1);
});

test('撤销后不进入下一个候选、不提交，也不接受迟到的取码结果', async () => {
  for (const phase of ['connecting', 'prepare', 'retry', 'reply']) {
    const f = fixture(socket => {
      if (phase === 'connecting' || phase === 'retry') f.cancel();
      if (phase === 'retry') socket.emit('error', transportError('ETIMEDOUT'));
      else connected(socket);
    }, (socket, callback) => {
      f.cancel();
      socket.emit('data', response);
      socket.emit('end');
      callback();
    });
    await assert.rejects(f.run('short', link => {
      if (phase === 'prepare') f.cancel();
      return short(link);
    }), { wxFailure: 'aborted' });
    assert.equal(f.writes.length, Number(phase === 'reply'));
    f.cleaned(1);
  }
});

test('已收到 HTTP 拒绝但后续响应未结束也保留状态码，不会改报超时或重发', async () => {
  const f = fixture(connected, (socket, callback) => {
    socket.emit('data', Buffer.from('HTTP/1.'));
    callback();
    setImmediate(() => socket.emit('data', Buffer.from('1 403 Forbidden\r\n\r\n')));
  });
  await assert.rejects(f.run('short', short), { wxStage: 'code_exchange', wxFailure: 'http_status', httpStatus: 403 });
  assert.equal(f.writes.length, 1);
  f.cleaned(1);
});

test('写入后完整的 HTTP 拒绝优先于写失败或超时，不提交到其他地址', async () => {
  for (const status of [403, 407, 503]) {
    for (const mode of ['write-error', 'write-timeout', 'cancel', 'partial']) {
      const f = fixture(connected, (socket, callback) => {
        socket.emit('data', Buffer.from('HTTP/1.1 '));
        socket.emit('data', Buffer.from(`${status} Error`));
        if (mode !== 'partial') socket.emit('data', Buffer.from('\r\n'));
        if (mode === 'cancel') f.cancel();
        if (mode !== 'write-timeout') callback(Object.assign(transportError('ECONNRESET'), { httpStatus: 500 }));
      });
      const expected = mode === 'cancel' ? { wxFailure: 'aborted' }
        : mode === 'partial' ? { wxStage: 'code_exchange', wxFailure: 'unconfirmed', httpStatus: null }
          : { wxStage: 'code_exchange', wxFailure: 'http_status', httpStatus: status };
      await assert.rejects(f.run('short', short), expected);
      assert.equal(f.writes.length, 1);
      f.cleaned(1);
    }
  }
});

test('写入前到达的响应无效，不能据此提交、切换地址或返回 HTTP 状态', async () => {
  for (const status of [200, 403]) {
    const f = fixture(socket => {
      connected(socket);
      socket.emit('data', Buffer.from(`HTTP/1.0 ${status} Ignored\r\n\r\n`));
      if (status === 403) socket.emit('end');
    }, (_, callback) => callback());
    await assert.rejects(f.run('short', short), { wxStage: 'short_link', wxFailure: 'network', httpStatus: null });
    assert.deepEqual(f.writes, []);
    f.cleaned(1);
  }
});

test('明确的凭据拒绝只传递既有授权错误码，不保留地址、原始消息或其他数字', async () => {
  for (const code of [40188, 40030, 42007, -40188, 401880, '40188', undefined]) {
    const f = fixture(connected, (_, callback) => callback());
    await assert.rejects(f.run('long', async link => {
      await link.submit(Buffer.from('auth'));
      throw Object.assign(transportError('ECONNRESET'), { manualAuthRejected: true, wxCode: code });
    }), error => {
      const known = [40188, 40030, 42007].includes(code);
      assert.equal(error.message, known ? `ManualAuth rejected: code=${code}` : 'ManualAuth rejected');
      assert.equal(error.wxCode, known ? code : undefined);
      assert.doesNotMatch(String(error) + JSON.stringify(error), /fixture-private|192\.0\.2/);
      return true;
    });
    assert.equal(f.writes.length, 1);
    f.cleaned(1);
  }
});
