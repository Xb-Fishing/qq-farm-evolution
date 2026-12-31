'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * 微信登录提醒服务（Bark）单测：主审 5 个已执行反例的回归 +
 * 代次去重 / fail-closed 落盘 / 图片能力吊销 / 守卫化守望。
 * 全部走真实 async 服务与注入的 fetch/adapter，不用同步假件。
 */

const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47]), Buffer.alloc(32)]);
const PNG_B64 = PNG_BYTES.toString('base64');

function deferred() {
  let resolve;
  const reject = () => resolve();
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve, reject };
}

function mkFetch(log, results = []) {
  let cursor = 0;
  return async (url, init) => {
    log.push({ url, init });
    const preset = results[cursor++] || { ok: true, json: { code: 200 } };
    return {
      ok: preset.ok !== false,
      status: preset.status || 200,
      json: async () => preset.json,
    };
  };
}

function baseAccount(overrides = {}) {
  return {
    id: '101', name: '农场号A', platform: 'wx', username: 'owner1',
    wxid: 'openid-A', refreshtoken: 'r1', loginBuffer: 'b1',
    ...overrides,
  };
}

function harness({ accounts, fetchResults, completeResults = [], completeRescan, retryResults = [], retrySaved, clockStart = 1_000_000 } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-wxlr-'));
  const registryFile = path.join(dataDir, 'wx-login-reminder.json');
  const sent = [];
  const logs = [];
  const clock = { now: clockStart };
  const adapterCalls = { qr: 0, cancelled: [], checkQr: [], farmCode: [] };
  const completions = [];
  const retries = [];
  let qrGate = null; // 非空时 getQRCode 挂起直至放行
  const accountList = accounts || [baseAccount()];
  const adapter = {
    getQRCode: async _owner => {
      adapterCalls.qr += 1;
      if (qrGate) await qrGate.promise;
      const createdAt = clock.now;
      return {
        Success: true,
        Data: {
          Uuid: `sess-${adapterCalls.qr}`,
          QrBase64: PNG_B64,
          CreatedAt: createdAt,
          ExpiresAt: createdAt + 300_000,
        },
      };
    },
    checkQR: async (sessionId, owner) => {
      adapterCalls.checkQr.push({ sessionId, owner });
      return { Success: true, Data: { status: 0 } };
    },
    cancelWxSession: (sessionId, owner) => {
      adapterCalls.cancelled.push({ sessionId, owner });
      return true;
    },
    getWxSessionInfo: () => null,
  };
  const defaultCompleteRescan = async (opts) => {
    completions.push(opts);
    if (typeof opts.isCurrent === 'function' && !opts.isCurrent()) {
      return { ok: false, superseded: true };
    }
    return completeResults.shift() || { ok: true, started: true };
  };
  const defaultRetrySaved = async (opts) => {
    retries.push(opts);
    if (typeof opts.isCurrent === 'function' && !opts.isCurrent()) {
      return { ok: false, superseded: true };
    }
    return retryResults.shift() || { ok: true, started: true };
  };
  const service = require('../src/services/wx-login-reminder').createWxLoginReminderService({
    getAccounts: () => ({ accounts: accountList.filter(Boolean) }),
    log: (level, message, extra) => logs.push({ level, message, extra }),
    addAccountLog: () => {},
    fetchImpl: mkFetch(sent, fetchResults),
    now: () => clock.now,
    watcherPollMs: 5,
    adapter,
    completeRescan: completeRescan || defaultCompleteRescan,
    retrySaved: retrySaved || defaultRetrySaved,
    registryFile: () => registryFile,
  });
  return {
    dataDir, registryFile, service, sent, logs, clock, adapterCalls, completions, retries,
    accountList, adapter,
    setQrGate: gate => { qrGate = gate; },
  };
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return predicate();
}

async function enableBark(h, owner = 'owner1', overrides = {}) {
  await h.service.setUserConfig(owner, {
    enabled: true,
    deviceKey: 'device-key-of-owner',
    serverUrl: 'https://panel.example.com',
    ...overrides,
  });
}

test('反例1回归：注册表落盘失败绝不外发（fail closed）', async () => {
  const h = harness();
  // 把注册表路径指到一个无法创建的位置：写声明必然失败。
  const blocker = path.join(h.dataDir, 'not-a-dir');
  fs.writeFileSync(blocker, 'x');
  const broken = require('../src/services/wx-login-reminder').createWxLoginReminderService({
    getAccounts: () => ({ accounts: [baseAccount()] }),
    log: () => {},
    fetchImpl: mkFetch(h.sent),
    registryFile: () => path.join(blocker, 'sub', 'wx-login-reminder.json'),
  });
  await enableBark(h);
  const result = await broken.noteCredentialInvalid('101');
  assert.equal(result, false);
  assert.equal(h.sent.length, 0, '声明落不下来就一条都不能外发');
  // 健康路径对照：同一账号正常注册表可以外发。
  const ok = await h.service.noteCredentialInvalid('101');
  assert.equal(ok, true);
  assert.equal(h.sent.length, 1);
  assert.equal(h.service.getIncident('101').lastError, '', '成功提醒不得被展示为发送失败');
});

test('反例1回归：损坏的注册表进入阻断态，读取容错但外发为零', async () => {
  const h = harness();
  fs.writeFileSync(h.registryFile, '{corrupt json');
  const strict = require('../src/services/wx-login-reminder').createWxLoginReminderService({
    getAccounts: () => ({ accounts: [baseAccount()] }),
    log: () => {},
    fetchImpl: mkFetch(h.sent),
    registryFile: () => h.registryFile,
  });
  await assert.rejects(strict.setUserConfig('owner1', { enabled: true }), /REGISTRY_UNAVAILABLE/);
  assert.equal(await strict.noteCredentialInvalid('101'), false);
  assert.equal(h.sent.length, 0);
});

test('一代次只发一条：并发/重复/重启/发送失败都不补发', async () => {
  const h = harness();
  await enableBark(h);
  await Promise.all([
    h.service.noteCredentialInvalid('101'),
    h.service.noteCredentialInvalid('101'),
    h.service.noteCredentialInvalid('101'),
  ]);
  await h.service.noteCredentialInvalid('101');
  assert.equal(h.sent.length, 1, '并发与重复只允许一次外发');

  // 进程“重启”：同一注册表文件上的新实例。
  const reborn = require('../src/services/wx-login-reminder').createWxLoginReminderService({
    getAccounts: () => ({ accounts: [baseAccount()] }),
    log: () => {}, fetchImpl: mkFetch(h.sent), registryFile: () => h.registryFile,
  });
  await reborn.noteCredentialInvalid('101');
  assert.equal(h.sent.length, 1, '重启后同代次不补发');

  // token 轮换 / 改备注 / 到期时间变化都不是新扫码，不得重新武装。
  h.accountList[0] = baseAccount({ refreshtoken: 'rotated', name: '农场号A2', wxCredentialExpiresAt: 1 });
  await h.service.noteCredentialInvalid('101');
  assert.equal(h.sent.length, 1, '轮换/改名不重新提醒');

  // 新扫码被接受后，下一次失效允许再提醒。
  await h.service.noteAcceptedScan('101');
  h.accountList[0] = baseAccount({ refreshtoken: 'fresh-token' });
  await h.service.noteCredentialInvalid('101');
  assert.equal(h.sent.length, 2, '接受新扫码后新一代次可再提醒');
});

test('发送失败保留声明不风暴，lastError 落盘且不含密钥', async () => {
  const h = harness({ fetchResults: [{ ok: false, status: 502, json: {} }] });
  await enableBark(h);
  await h.service.noteCredentialInvalid('101');
  await h.service.noteCredentialInvalid('101');
  assert.equal(h.sent.length, 1);
  const incident = h.service.getIncident('101');
  assert.equal(incident.needsRescan, true);
  assert.equal(incident.sentAt, 0, '失败不算送达');
  assert.ok(incident.lastError.length > 0);
  const persisted = JSON.parse(fs.readFileSync(h.registryFile, 'utf8'));
  assert.ok(!String(persisted.incidents['101'].lastError).includes('device-key-of-owner'),
    '事件记录不得携带设备 Key');
});

test('未启用/缺 Key 只记 needsRescan；启用后补发一次', async () => {
  const h = harness();
  await h.service.noteCredentialInvalid('101');
  assert.equal(h.sent.length, 0);
  assert.equal(h.service.getIncident('101').needsRescan, true);

  await enableBark(h);
  const dispatched = await h.service.dispatchPendingForUser('owner1');
  assert.deepEqual(dispatched, ['101']);
  assert.equal(h.sent.length, 1, '启用后补发且仅一条');
  await h.service.dispatchPendingForUser('owner1');
  assert.equal(h.sent.length, 1);
});

test('配置按用户隔离；日志不泄漏设备 Key；文件 0600/目录 0700', async () => {
  const h = harness();
  await h.service.setUserConfig('owner1', { enabled: true, deviceKey: 'key-A', serverUrl: 'https://a.example.com' });
  await h.service.setUserConfig('owner2', { enabled: false, deviceKey: 'key-B' });
  assert.equal(h.service.getUserConfig('owner1').deviceKey, 'key-A');
  assert.equal(h.service.getUserConfig('owner2').deviceKey, 'key-B');
  assert.equal(h.service.getUserConfig('owner2').serverUrl, '');

  await h.service.noteCredentialInvalid('101'); // owner1
  h.accountList[0] = baseAccount({ id: '102', username: 'owner2' });
  await h.service.noteCredentialInvalid('102');
  for (const entry of h.logs) {
    assert.ok(!JSON.stringify(entry).includes('key-A') && !JSON.stringify(entry).includes('key-B'), '日志不得携带设备 Key');
  }
  assert.equal(h.sent.length, 1, '只有启用的 owner1 收到推送');
  assert.equal(JSON.parse(h.sent[0].init.body).device_key, 'key-A');

  const mode = fs.statSync(h.registryFile).mode & 0o777;
  assert.equal(mode, 0o600, '注册表文件必须 0600');
  assert.equal(fs.statSync(h.dataDir).mode & 0o777, 0o700, '数据目录必须 0700');
});

test('Bark 严格校验：HTTP/厂商 code/非 JSON/超时；粘贴完整链接可解析目标', async () => {
  const h = harness();
  const { parseBarkTarget } = require('../src/services/wx-login-reminder');
  const target = parseBarkTarget('https://bark.selfhost.cn/abc123KEY/标题/内容', '');
  assert.deepEqual(target, { server: 'https://bark.selfhost.cn', key: 'abc123KEY' });

  const noKey = await h.service.sendBark({ deviceKey: '', barkServer: 'https://api.day.app' }, { body: 'x' });
  assert.equal(noKey.ok, false);
  assert.equal(noKey.error.includes('Key'), true);

  const failing = harness({ fetchResults: [
    { ok: true, status: 200, json: { code: 400 } },
    { ok: true, status: 200, json: 'not-json' },
  ] });
  const r1 = await failing.service.sendBark({ deviceKey: 'k' }, { body: 'x' });
  assert.equal(r1.ok, false, '厂商 code!=200 必须判失败');
  const r2 = await failing.service.sendBark({ deviceKey: 'k' }, { body: 'x' });
  assert.equal(r2.ok, false, '非 JSON 响必须判失败');

  const hanging = harness();
  const stalled = require('../src/services/wx-login-reminder').createWxLoginReminderService({
    getAccounts: () => ({ accounts: [] }), log: () => {},
    // 挂起但尊重 abort 信号：超时只能由 AbortController 兜底（真实 fetch 语义）。
    fetchImpl: (url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const error = new Error('The operation was aborted');
        error.name = 'AbortError';
        reject(error);
      });
    }),
    registryFile: () => path.join(hanging.dataDir, 'r.json'),
  });
  const result = await Promise.race([
    stalled.sendBark({ deviceKey: 'k' }, { body: 'x' }),
    new Promise((resolve, reject) =>
      setTimeout(() => reject(new Error('发送无界：AbortController 超时未生效')), 11_500)),
  ]);
  assert.deepEqual(result, { ok: false, error: 'Bark 发送超时' }, '超时必须有界且归因为超时');
});

test('反例3回归：图片能力绑定账号存在性/属主/wxid/代次', async () => {
  const h = harness();
  await enableBark(h);
  const result = await h.service.requestQrPush({ account: h.accountList[0] });
  assert.equal(result.pushed, true);
  assert.ok(h.sent[0].init.body.includes('"image":"https://panel.example.com/api/wx-login-qr-image/'));
  const token = result.imageToken;
  assert.ok(h.service.getQrImage(token), '有效令牌返回 PNG');

  // 账号被删除：令牌立即整体吊销（410 语义）。
  h.accountList[0] = null;
  assert.equal(h.service.getQrImage(token), null, '账号删除后不得再吐图');
  h.accountList[0] = baseAccount();
  const token2 = (await h.service.requestQrPush({ account: h.accountList[0] })).imageToken;
  // 换属主 / 换微信 / 新扫码代次：全部吊销。
  h.accountList[0] = baseAccount({ username: 'someone-else' });
  assert.equal(h.service.getQrImage(token2), null, '换属主吊销');
  h.accountList[0] = baseAccount({ wxid: 'openid-B' });
  assert.equal(h.service.getQrImage(token2), null, '换微信吊销');
  h.accountList[0] = baseAccount();
  const token3 = (await h.service.requestQrPush({ account: h.accountList[0] })).imageToken;
  await h.service.noteAcceptedScan('101');
  assert.equal(h.service.getQrImage(token3), null, '新扫码代次吊销旧图');
  // 本地会话到期后同样视为吊销。
  const token4 = (await h.service.requestQrPush({ account: h.accountList[0] })).imageToken;
  h.clock.now += 300_001;
  assert.equal(h.service.getQrImage(token4), null, '过期吊销');
});

test('反例2回归：getQRCode 等待期间新扫码被接受，迟到二维码不得发送/占位', async () => {
  const h = harness();
  await enableBark(h);
  const gate = deferred();
  h.setQrGate(gate);
  const pending = h.service.requestQrPush({ account: h.accountList[0] });
  await new Promise(resolve => setImmediate(resolve));
  await h.service.noteAcceptedScan('101'); // 等待期间：面板保存了新扫码
  gate.resolve();
  const result = await pending;
  assert.equal(result.superseded, true, '迟到请求必须自判被取代');
  assert.deepEqual(h.adapterCalls.cancelled, [{ sessionId: 'sess-1', owner: 'owner1' }], '迟到二维码的本地会话要取消');
  assert.equal(h.sent.length, 0, '不得外发任何推送');
  assert.equal(h.service.getPendingSession('101'), null, '不得覆盖/保留为新状态');
});

test('新的显式发送先立即取代旧会话（不等新二维码返回）', async () => {
  const h = harness();
  await enableBark(h);
  const first = await h.service.requestQrPush({ account: h.accountList[0] });
  const gate = deferred();
  h.setQrGate(gate);
  const second = h.service.requestQrPush({ account: h.accountList[0] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.service.getPendingSession('101'), null, '旧 pending 已即时清除');
  assert.equal(h.service.getQrImage(first.imageToken), null, '旧图片能力已吊销');
  assert.deepEqual(h.adapterCalls.cancelled, [{ sessionId: 'sess-1', owner: 'owner1' }], '旧 adapter 会话已取消');
  gate.resolve();
  const result = await second;
  assert.equal(result.session.sessionId, 'sess-2');
});

test('并发点击合并为一次请求；重复点击各自成功但不风暴', async () => {
  const h = harness();
  await enableBark(h);
  const gate = deferred();
  h.setQrGate(gate);
  const p1 = h.service.requestQrPush({ account: h.accountList[0] });
  const p2 = h.service.requestQrPush({ account: h.accountList[0] });
  gate.resolve();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1, r2, '同一账号并发请求必须合并为同一 Promise 结果');
  assert.equal(h.adapterCalls.qr, 1);
});

for (const [wxStage, label] of [
  ['qr_poll', '扫码状态查询'], ['oauth_callback', '授权兑换'], ['login_buffer', '登录凭据兑换'],
]) {
  test(`自助重扫遇到${label} HTTP 403 时只检查一次，保留原账号并允许换新码`, async () => {
    const h = harness();
    const account = h.accountList[0];
    const original = { ...account };
    let checks = 0;
    h.adapter.checkQR = async () => {
      checks++;
      return { Success: false, definitive: true, wxStage, httpStatus: 403, Message: 'fixture-private' };
    };
    const first = await h.service.requestQrPush({ account });
    // 等过一次守望间隔，确认没有用拒绝后的同一会话继续轮询。
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(checks, 1);
    const pending = h.service.getPendingSession(account.id);
    assert.equal(pending.state, 'error');
    assert.ok(pending.detail.includes(label));
    assert.match(pending.detail, /HTTP 403/);
    assert.doesNotMatch(pending.detail, /fixture-private/);
    assert.equal(pending.qrBase64, '');
    assert.equal(h.service.getQrImage(first.imageToken), null);
    assert.deepEqual(account, original);
    assert.equal(h.completions.length, 0);
    assert.equal(h.service.needsRescan(account.id), false);

    h.adapter.checkQR = async () => ({ Success: true, Data: { acctSectResp: { userName: account.wxid } } });
    const next = await h.service.requestQrPush({ account });
    assert.notEqual(next.session.sessionId, first.session.sessionId);
    assert.ok(await waitFor(() => h.service.getPendingSession(account.id)?.state === 'saved'));
    assert.deepEqual(h.completions.map(call => call.sessionId), [next.session.sessionId]);
  });
}

test('自助重扫旧会话迟到的拒绝不打断新会话，临时 HTTP 503 后继续完成', async () => {
  const h = harness();
  const account = h.accountList[0];
  const old = deferred();
  let checks = 0;
  h.adapter.checkQR = async () => {
    checks++;
    if (checks === 1) {
      await old.promise;
      return { Success: false, definitive: true, wxStage: 'login_buffer', httpStatus: 403 };
    }
    if (checks === 2) return { Success: false, definitive: false, wxStage: 'login_buffer', httpStatus: 503 };
    return { Success: true, Data: { acctSectResp: { userName: account.wxid } } };
  };
  await h.service.requestQrPush({ account });
  const next = await h.service.requestQrPush({ account });
  old.resolve();
  assert.ok(await waitFor(() => h.service.getPendingSession(account.id)?.state === 'saved'));
  assert.equal(checks, 3);
  assert.deepEqual(h.completions.map(call => call.sessionId), [next.session.sessionId]);
});

test('守望：扫码→确认→守卫化保存→saved；浏览器关闭不中断', async () => {
  const h = harness();
  await enableBark(h);
  const script = [
    { Success: true, Data: { status: 0 } },
    { Success: true, Data: { status: 1 } },
    { Success: true, Data: { acctSectResp: { userName: 'openid-A' } } },
  ];
  let cursor = 0;
  h.adapter.checkQR = async () => script[Math.min(cursor++, script.length - 1)];
  await h.service.requestQrPush({ account: h.accountList[0] });
  assert.ok(await waitFor(() => h.service.getPendingSession('101')?.state === 'saved'),
    '服务端守望应完成扫码并进入 saved');
  assert.equal(h.completions.length, 1);
  assert.equal(h.completions[0].openid, 'openid-A');
  assert.equal(h.completions[0].owner, 'owner1');
  assert.equal(typeof h.completions[0].isCurrent, 'function', '保存链必须拿到 isCurrent 守卫');
  // 保存后守望停止：不再有新的轮询增长。
  const polls = h.adapterCalls.checkQr.length;
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(h.adapterCalls.checkQr.length, polls, '终态后守望必须停止轮询');
});

test('noteAcceptedScan(keepSessionId)：自身完成保留 saved 状态并推进代次；外来扫码立即取代', async () => {
  const h = harness();
  await enableBark(h);
  const first = await h.service.requestQrPush({ account: h.accountList[0] });
  const sessionId = first.session.sessionId;
  // 自身保存链的完成：保留 pending（状态.saved）+ 代次推进 + 图片令牌按代次吊销。
  await h.service.noteAcceptedScan('101', { keepSessionId: sessionId });
  const kept = h.service.getPendingSession('101');
  assert.ok(kept, '自身完成不得清掉自己的 pending（保存链还要继续启动账号）');
  assert.equal(kept.state, 'saved');
  assert.equal(kept.sessionId, sessionId);
  // 代次已推进：同一账号的旧失效事件不得再命中（getIncident 已清）。
  assert.equal(h.service.getIncident('101'), null);
  assert.equal(h.service.getQrImage(first.imageToken), null, '代次推进后旧图片令牌按绑定检查吊销');
  // 同账号再次失效 → 新代次允许重新提醒（外部代次推进证据）；
  // 终态失效提醒到点即推送一张二维码（sess-2）。
  await h.service.noteCredentialInvalid('101');
  assert.equal(h.service.getIncident('101').needsRescan, true);

  // 外来/面板已接受的扫码：立即取代旧会话（不等注册表落盘）。
  const second = await h.service.requestQrPush({ account: h.accountList[0] });
  assert.equal(second.session.sessionId, 'sess-3', '终态提醒已生成过 sess-2，手动重发是新会话');
  await h.service.noteAcceptedScan('101');
  assert.equal(h.service.getPendingSession('101'), null, '外来已接受扫码必须清空旧 pending');
  assert.equal(h.service.getQrImage(second.imageToken), null);
});

test('守望被更新的扫码取代：守卫失败不得改写新状态', async () => {
  const gate = deferred();
  let authorized = false;
  // 保存链挂起：期间发生新的已接受扫码。单实例守卫（生产是共享单例）。
  const h = harness({
    completeRescan: async opts => {
      await gate.promise;
      return opts.isCurrent() ? { ok: true, started: true } : { ok: false, superseded: true };
    },
  });
  await enableBark(h);
  h.adapter.checkQR = async () => {
    if (!authorized) {
      authorized = true;
      return { Success: true, Data: { acctSectResp: { userName: 'openid-A' } } };
    }
    return { Success: true, Data: { status: 0 } };
  };
  await h.service.requestQrPush({ account: h.accountList[0] });
  assert.ok(await waitFor(() => authorized), '守望应发起首次轮询并拿到授权');
  await new Promise(resolve => setImmediate(resolve));
  await h.service.noteAcceptedScan('101'); // 保存挂起期间：新扫码被接受
  gate.resolve();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(h.service.getPendingSession('101'), null,
    '新扫码已清空旧 pending；旧守望不得写入任何 saved/error 状态');
});

test('守望换码临时失败 → code_pending（无自动重试循环），显式重试后完成', async () => {
  const h = harness({ completeResults: [
    { ok: false, retryable: true, error: '换取农场码失败: 网络波动' },
  ] });
  await enableBark(h);
  let authorized = false;
  h.adapter.checkQR = async () => {
    if (!authorized) {
      authorized = true;
      return { Success: true, Data: { acctSectResp: { userName: 'openid-A' } } };
    }
    return { Success: true, Data: { status: 0 } };
  };
  await h.service.requestQrPush({ account: h.accountList[0] });
  assert.ok(await waitFor(() => h.service.getPendingSession('101')?.state === 'code_pending'),
    '临时换码失败必须停在 code_pending（凭据已持久化、登录未收口）');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(h.completions.length, 1, '不得自动循环重试换码');

  // 显式重试走持久凭据链（不重发二维码、不重放确认、不推进代次）。
  const retry = await h.service.retryCompleteLogin(h.accountList[0]);
  assert.equal(retry.ok, true);
  assert.equal(h.retries.length, 1, '显式重试必须落到 retrySaved');
  assert.equal(typeof h.retries[0].isCurrent, 'function');
  assert.equal(h.completions.length, 1, '重试不再走扫码完成链');
  assert.equal(h.service.getPendingSession('101').state, 'saved');
  // 已保存且无待收口：幂等返回，不再发起新的重试。
  const again = await h.service.retryCompleteLogin(h.accountList[0]);
  assert.equal(again.ok, true, '已保存的会话幂等返回成功');
  assert.equal(h.retries.length, 1);
});

// ── 可信连接收口同步内存 pending（2026-10-04 主审复现修复）──
// 真实恢复 worker 连上后：检查点清了但内存 pending 还停在 code_pending，
// 页面会继续显示「重试完成登录」，用户再点 = 多换一次 Code、重启健康农场。
// completeRescan 桩按真实保存链起舞：noteAcceptedScan（推进代次+刷新
// pending 快照）→ noteScanCodePending（检查点），再返回业务结果。
function realDanceHarness(outcomes = []) {
  const holder = { impl: null };
  const queue = [...outcomes];
  const h = harness({
    completeRescan: async opts => holder.impl(opts),
  });
  let authorized = false;
  h.adapter.checkQR = async () => {
    if (!authorized) {
      authorized = true;
      return { Success: true, Data: { acctSectResp: { userName: 'openid-A' } } };
    }
    return { Success: true, Data: { status: 0 } };
  };
  holder.impl = async (opts) => {
    const accepted = await h.service.noteAcceptedScan(opts.accountId, {
      keepSessionId: opts.sessionId, owner: opts.owner, wxid: opts.openid,
    });
    if (accepted === false) return { ok: false, superseded: true };
    await h.service.noteScanCodePending(opts.accountId, {
      generation: accepted, stage: 'code_pending', error: '', owner: opts.owner, wxid: opts.openid,
    });
    return queue.shift() || { ok: false, retryable: true, error: '换取农场码失败: 网络波动' };
  };
  return h;
}

test('可信连接收口：检查点清除后同代次 code_pending 翻转为 saved，stale 重试入口消失', async () => {
  const h = realDanceHarness();
  await enableBark(h);
  await h.service.requestQrPush({ account: h.accountList[0] });
  assert.ok(await waitFor(() => h.service.getPendingSession('101')?.state === 'code_pending'));
  const checkpoint = h.service.getScanCheckpoint('101');
  assert.ok(checkpoint, '换码临时失败必须留下持久检查点');

  // 可信 runtime 的连接收口（connected:true，携带捕获代次/绑定）。
  const cleared = await h.service.noteScanCodeResolved('101', {
    generation: checkpoint.generation, owner: 'owner1', wxid: 'openid-A', connected: true,
  });
  assert.equal(cleared, true, '真实清除必须返回 true');
  assert.equal(h.service.getScanCheckpoint('101'), null);
  const pending = h.service.getPendingSession('101');
  assert.equal(pending.state, 'saved', '自动恢复后不得再把该轮当需要补登录');
  assert.equal(pending.detail, '', '旧的失败说明必须清掉');
  // 页面重试入口判定（code_pending 或检查点存在才可重试）双双失效。
  const help = h.service.getHelpStatus(h.accountList[0]);
  assert.equal(help.pending.state, 'saved');
  assert.equal(help.scanCheckpoint, null);

  // 陈旧代次的清除请求：不动任何状态，返回真实 false。
  const stale = await h.service.noteScanCodeResolved('101', {
    generation: checkpoint.generation, owner: 'owner1', wxid: 'openid-A', connected: true,
  });
  assert.equal(stale, false);
});

test('可信连接收口：同代次新开的未确认二维码绝不被误标 saved', async () => {
  const h = realDanceHarness();
  await enableBark(h);
  await h.service.requestQrPush({ account: h.accountList[0] });
  assert.ok(await waitFor(() => h.service.getPendingSession('101')?.state === 'code_pending'));

  // 用户在自动恢复前又开了一张新二维码（新二维码不推进扫码代次）。
  await h.service.requestQrPush({ account: h.accountList[0] });
  const fresh = h.service.getPendingSession('101');
  assert.equal(fresh.state, 'pending', '新二维码会话处于等待扫码');

  const checkpoint = h.service.getScanCheckpoint('101');
  assert.ok(checkpoint);
  const cleared = await h.service.noteScanCodeResolved('101', {
    generation: checkpoint.generation, owner: 'owner1', wxid: 'openid-A', connected: true,
  });
  assert.equal(cleared, true, '检查点本身按绑定合法清除');
  assert.equal(h.service.getScanCheckpoint('101'), null);
  const after = h.service.getPendingSession('101');
  assert.equal(after.state, 'pending', '未确认的新二维码不得被连接收口标成 saved');
  assert.equal(after.sessionId, fresh.sessionId);
});

test('definitive 清除（无 connected）：检查点清掉但 pending 不得被冒充保存成功', async () => {
  const h = realDanceHarness();
  await enableBark(h);
  await h.service.requestQrPush({ account: h.accountList[0] });
  assert.ok(await waitFor(() => h.service.getPendingSession('101')?.state === 'code_pending'));
  const checkpoint = h.service.getScanCheckpoint('101');
  assert.ok(checkpoint);

  // 保存链/重试链自己的收口不观察连接：只清检查点，不编造保存状态。
  const cleared = await h.service.noteScanCodeResolved('101', {
    generation: checkpoint.generation, owner: 'owner1', wxid: 'openid-A',
  });
  assert.equal(cleared, true);
  assert.equal(h.service.getScanCheckpoint('101'), null);
  const pending = h.service.getPendingSession('101');
  assert.equal(pending.state, 'code_pending', '旧失效清除语义不变：不冒充保存成功');
});

test('可信连接收口：saved+启动失败说明（start_pending）同样清 detail', async () => {
  const h = realDanceHarness([{ ok: true, started: false, error: '账号启动失败: worker boot failed' }]);
  await enableBark(h);
  await h.service.requestQrPush({ account: h.accountList[0] });
  assert.ok(await waitFor(() => h.service.getPendingSession('101')?.state === 'saved'));
  const pending = h.service.getPendingSession('101');
  assert.equal(pending.detail, '账号启动失败: worker boot failed');
  // 重试链换码成功但启动被拒：检查点停在 start_pending 阶段。
  assert.ok(await h.service.noteScanCodePending('101', { stage: 'start_pending', error: '' }));
  assert.equal(h.service.getScanCheckpoint('101').stage, 'start_pending');

  const cleared = await h.service.noteScanCodeResolved('101', {
    generation: h.service.getScanCheckpoint('101').generation,
    owner: 'owner1', wxid: 'openid-A', connected: true,
  });
  assert.equal(cleared, true);
  assert.equal(h.service.getScanCheckpoint('101'), null);
  const after = h.service.getPendingSession('101');
  assert.equal(after.state, 'saved');
  assert.equal(after.detail, '', '自动恢复后旧的启动失败说明不再吓用户');
});

test('P1-B 回归：旧完成的 noteAcceptedScan 排队期间新二维码请求到来 → 旧接受回绝、新请求不受污染', async () => {
  const h = harness();
  await enableBark(h);
  const first = await h.service.requestQrPush({ account: h.accountList[0] });
  // 旧二维码的完成回调：锁外看自己的会话仍是当前会话（ownCompletion 成立），
  // 但其注册表临界区要等互斥队列执行——期间用户同步发起了新二维码请求。
  const acceptance = h.service.noteAcceptedScan('101', { keepSessionId: first.session.sessionId });
  const newer = h.service.requestQrPush({ account: h.accountList[0] });
  const [accepted, newResult] = await Promise.all([acceptance, newer]);
  assert.equal(accepted, false, '被新请求取代的迟到完成不得推进代次（临界区内复验）');
  assert.notEqual(newResult.superseded, true, '旧回调不得把新二维码请求污染成 superseded');
  assert.equal(newResult.session.sessionId, 'sess-2');
  assert.ok(newResult.imageToken, '新二维码正常注册图片能力');
  // 新二维码才是当前会话：旧会话的图片能力已随取代吊销。
  assert.equal(h.service.getQrImage(first.imageToken), null);
});

test('noteAcceptedScan 显式绑定：属主/微信失配或守卫拒绝 → false，不推进代次', async () => {
  const h = harness();
  await enableBark(h);
  const first = await h.service.requestQrPush({ account: h.accountList[0] });
  const sessionId = first.session.sessionId;
  // 属主失配。
  assert.equal(await h.service.noteAcceptedScan('101', {
    keepSessionId: sessionId, owner: 'someone-else',
  }), false);
  // 微信失配。
  assert.equal(await h.service.noteAcceptedScan('101', {
    keepSessionId: sessionId, wxid: 'openid-OTHER',
  }), false);
  // 守卫拒绝（被更新操作取代）。
  assert.equal(await h.service.noteAcceptedScan('101', {
    keepSessionId: sessionId, guard: () => false,
  }), false);
  // 会话已让位（新二维码取代后）的迟到完成。
  const second = await h.service.requestQrPush({ account: h.accountList[0] });
  assert.equal(await h.service.noteAcceptedScan('101', {
    keepSessionId: sessionId, guard: () => true,
  }), false);
  // 以上全部被拒：代次未推进，新二维码不受影响。
  assert.equal(h.service.getQrImage(second.imageToken) !== null, true);
  assert.ok(h.service.getPendingSession('101').sessionId === second.session.sessionId);
  // 正确绑定 + 当前会话 → 推进并返回新代次（>=1）。
  const generation = await h.service.noteAcceptedScan('101', {
    keepSessionId: second.session.sessionId, owner: 'owner1', wxid: 'openid-A', guard: () => true,
  });
  assert.equal(typeof generation, 'number');
  assert.ok(generation >= 1, '成功接受返回新代次');
  assert.equal(h.service.getPendingSession('101').state, 'saved');
});

test('守望二维码过期 → expired 终态；轮询有界不越过本地会话截止', async () => {
  const h = harness();
  await enableBark(h);
  h.adapter.checkQR = async () => ({ Success: true, Data: { status: 0 } });
  await h.service.requestQrPush({ account: h.accountList[0] });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(h.service.getPendingSession('101').state, 'pending');
  h.clock.now += 300_001; // 本地会话到期
  assert.ok(await waitFor(() => h.service.getPendingSession('101')?.state === 'expired'),
    '到期必须收敛为 expired');
  const polls = h.adapterCalls.checkQr.length;
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(h.adapterCalls.checkQr.length, polls, '到期后轮询必须停止（有界）');
});

test.after(() => { /* tmpdirs 由操作系统清理策略处理，无需显式删除 */ });

test('自助重扫只在等扫码时回传图片，凭据已消费且登录仍在处理时保持 saving', async () => {
  const next = deferred();
  const resumed = deferred();
  const phone = deferred();
  let consumed = false;
  const h = harness({ completeRescan: async ({ accountId, sessionId, reminder }) => {
    reminder.noteSessionConsumed(sessionId, accountId);
    consumed = true;
    await resumed.promise;
    return { ok: true, started: true };
  } });
  await enableBark(h);
  const account = h.accountList[0];
  const view = () => h.service.getHelpStatus(account).pending;
  let step = 0;
  h.adapter.checkQR = async () => {
    if (step++ === 0) await next.promise;
    if (step === 1) return { Success: true, Data: { status: 1 } };
    await phone.promise;
    return { Success: true, Data: { acctSectResp: { userName: account.wxid } } };
  };
  try {
    await h.service.requestQrPush({ account });
    assert.equal(view().qrBase64, PNG_B64);
    next.resolve();
    assert.ok(await waitFor(() => view().state === 'scanned'));
    assert.equal(view().qrBase64, '');
    phone.resolve();
    assert.ok(await waitFor(() => consumed));
    assert.equal(view().state, 'saving');
    assert.equal(view().qrBase64, '');
    resumed.resolve();
    assert.ok(await waitFor(() => view().state === 'saved'));
    assert.equal(view().qrBase64, '');
  } finally { next.resolve(); phone.resolve(); resumed.resolve(); }
});

test('自助扫码在状态补查结束后停下，保留原账号和二维码失败原因', async () => {
  const h = harness();
  const account = h.accountList[0];
  const before = { ...account };
  let checks = 0;
  h.adapter.checkQR = async () => {
    checks++;
    return { Success: false, wxStage: 'qr_poll', definitive: true, wxFailure: 'poll_format', Message: 'fixture-private' };
  };
  const first = await h.service.requestQrPush({ account });
  assert.ok(await waitFor(() => h.service.getPendingSession(account.id)?.state === 'error'));
  await new Promise(resolve => setTimeout(resolve, 100));
  const pending = h.service.getPendingSession(account.id);
  assert.match(pending.detail, /扫码状态.*刷新二维码/);
  assert.doesNotMatch(pending.detail, /fixture-private/);
  assert.equal(checks, 1);
  assert.equal(pending.qrBase64, '');
  assert.equal(h.service.getQrImage(first.imageToken), null);
  assert.equal(h.completions.length, 0);
  assert.equal(h.service.needsRescan(account.id), false);
  assert.deepEqual(account, before);
});
