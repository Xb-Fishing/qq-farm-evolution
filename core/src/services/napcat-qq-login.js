'use strict';

const { createHash, randomUUID } = require('node:crypto');
const axios = require('axios');
const QRCode = require('qrcode');

const TASK_TTL = 150000;
const DEFAULT_NAPCAT_LOGIN_CONFIG = Object.freeze({
  enabled: false,
  napcatBase: '',
  napcatToken: '',
  packetBase: '',
  packetToken: '',
  packetCmd: 'LightAppSvc.mini_program_auth.GetCode',
  packetData: '0803121756315f5741545f53515f392e302e335f305f4944435f421af501693d376130353863646636653863613761636265353432663764306131343230326626696d73693d266d61633d30323a30303a30303a30303a30303a3030266d3d494351512041354639266f3d3026613d302673643d30266336343d312673633d3126703d313038302a32323231266169643d376130353863646636653863613761636265353432663764306131343230326626663d38344233266d6d3d30302663663d30302663633d30302671696d65693d2671696d656933363d267368617270503d31266e3d7769666926737570706f72745f78736a5f6c6976653d7472756526636c69656e745f6d6f643d64656661756c74220c0a0a31313132333836303239',
});

const ERROR_MESSAGES = Object.freeze({
  DISABLED: 'NapCat 扫码取码服务未启用或配置不完整',
  AUTH_FAILED: 'NapCat 登录失败，请检查 NapCat 地址和 Token',
  NAPCAT_UNREACHABLE: '无法连接 NapCat，请检查地址和网络',
  QR_FAILED: '刷新 QQ 二维码失败，请稍后重试',
  PACKET_FAILED: '取码服务请求失败，请检查取码服务地址和 Token',
  HTTP_API_FAILED: 'HTTPAPI 取码请求失败，请检查地址和网络',
  CODE_FAILED: '取码响应中没有找到登录 Code',
  NOT_FOUND: 'QQ 扫码任务不存在或已过期',
  EXPIRED: '二维码已过期，请重新获取',
  BUSY: '二维码正在处理中，请稍后重试',
  WAIT: '正在轮询扫码状态，请稍后',
  UNCONFIRMED: '请先使用手机 QQ 扫码确认登录',
  CANCEL_PENDING: '取消扫码尚未完成',
  FAILED: 'NapCat 扫码操作失败，请稍后重试',
});

function failure(code, detail = '') {
  const key = Object.prototype.hasOwnProperty.call(ERROR_MESSAGES, code) ? code : 'FAILED';
  const error = new Error(ERROR_MESSAGES[key]);
  error.code = key;
  if (detail) error.detail = detail;
  return error;
}

function safeError(error) {
  const key = error && Object.prototype.hasOwnProperty.call(ERROR_MESSAGES, error.code)
    ? error.code
    : 'FAILED';
  return { code: key, error: ERROR_MESSAGES[key] };
}

function text(value) {
  return String(value ?? '').trim();
}

function normalizeBaseUrl(raw, label) {
  const value = text(raw).replace(/\/+$/, '');
  if (!value) throw failure('DISABLED');
  let url;
  try {
    url = new URL(value);
  } catch {
    throw Object.assign(new Error(`${label}格式无效`), { code: 'CONFIG_INVALID' });
  }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password
    || url.search || url.hash) {
    throw Object.assign(new Error(`${label}须为 HTTP 或 HTTPS 地址，且不能包含登录信息、查询参数或片段`), { code: 'CONFIG_INVALID' });
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}

function normalizeHttpApiUrl(raw) {
  const value = text(raw);
  if (!value) return '';
  if ([...value].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
    throw Object.assign(new Error('HTTPAPI 地址格式无效'), { code: 'CONFIG_INVALID' });
  }
  if (value.length > 4096) {
    throw Object.assign(new Error('HTTPAPI 地址过长'), { code: 'CONFIG_INVALID' });
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw Object.assign(new Error('HTTPAPI 地址格式无效'), { code: 'CONFIG_INVALID' });
  }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.hash) {
    throw Object.assign(new Error('HTTPAPI 地址须为有效的 HTTP 或 HTTPS 完整地址'), { code: 'CONFIG_INVALID' });
  }
  return url.href;
}

/** 校验并合并管理员提交的配置；留空的 Token 保留原值。 */
function sanitizeNapcatConfigInput(input, current = DEFAULT_NAPCAT_LOGIN_CONFIG) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw Object.assign(new Error('配置参数无效'), { code: 'CONFIG_INVALID' });
  }
  const base = { ...DEFAULT_NAPCAT_LOGIN_CONFIG, ...(current || {}) };
  const keepToken = (value, previous) => (
    value === undefined || value === null || text(value) === '' ? text(previous) : text(value)
  );
  const readField = (key) => (input[key] === undefined || input[key] === null ? base[key] : input[key]);
  const normalizeOptionalBaseUrl = (raw, label) => (text(raw) ? normalizeBaseUrl(text(raw), label) : '');
  const next = {
    enabled: input.enabled === undefined ? base.enabled === true : input.enabled === true,
    napcatBase: normalizeOptionalBaseUrl(readField('napcatBase'), 'NapCat 地址'),
    napcatToken: keepToken(input.napcatToken, base.napcatToken),
    packetBase: normalizeOptionalBaseUrl(readField('packetBase'), '取码服务地址'),
    packetToken: keepToken(input.packetToken, base.packetToken),
    packetCmd: text(input.packetCmd || base.packetCmd) || DEFAULT_NAPCAT_LOGIN_CONFIG.packetCmd,
    packetData: text(input.packetData || base.packetData).replace(/\s+/g, '') || DEFAULT_NAPCAT_LOGIN_CONFIG.packetData,
  };
  if (next.enabled) {
    if (!next.napcatBase) {
      throw Object.assign(new Error('启用 NapCat 时请填写 NapCat 地址'), { code: 'CONFIG_INVALID' });
    }
    if (!next.napcatToken) {
      throw Object.assign(new Error('启用 NapCat 时请填写 NapCat Token'), { code: 'CONFIG_INVALID' });
    }
    if (!next.packetBase) {
      throw Object.assign(new Error('启用 NapCat 时请填写取码服务地址'), { code: 'CONFIG_INVALID' });
    }
    if (!next.packetToken) {
      throw Object.assign(new Error('启用 NapCat 时请填写取码服务 Token'), { code: 'CONFIG_INVALID' });
    }
  }
  if (!/^[0-9a-f]+$/i.test(next.packetData) || next.packetData.length % 2 !== 0) {
    throw Object.assign(new Error('取码数据必须是偶数长度的十六进制字符串'), { code: 'CONFIG_INVALID' });
  }
  return next;
}

function isConfigured(config) {
  return !!(config && config.enabled === true
    && text(config.napcatBase) && text(config.napcatToken)
    && text(config.packetBase) && text(config.packetToken));
}

function configInvalid(message) {
  return Object.assign(new Error(message), { code: 'CONFIG_INVALID' });
}

/** 校验单个账号的 HTTPAPI 配置；留空字段沿用当前账号值。 */
function sanitizeAccountHttpApiConfig(input, current = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw configInvalid('HTTPAPI 配置参数无效');
  }
  let httpApiEnabled = current?.httpApiEnabled === true;
  if (Object.hasOwn(input, 'httpApiEnabled')) {
    if (typeof input.httpApiEnabled !== 'boolean') throw configInvalid('HTTPAPI 开关参数无效');
    httpApiEnabled = input.httpApiEnabled;
  }
  let rawUrl = text(current?.httpApiUrl);
  if (Object.hasOwn(input, 'httpApiUrl')) {
    if (typeof input.httpApiUrl !== 'string') throw configInvalid('HTTPAPI 地址格式无效');
    rawUrl = input.httpApiUrl;
  }
  const httpApiUrl = normalizeHttpApiUrl(rawUrl);
  if (httpApiEnabled && !httpApiUrl) throw configInvalid('启用 HTTPAPI 时请填写请求地址');
  return { httpApiEnabled, httpApiUrl };
}

function isAccountHttpApiConfigured(account) {
  if (!account || String(account.platform || 'qq') === 'wx' || account.httpApiEnabled !== true) return false;
  try {
    return !!normalizeHttpApiUrl(account.httpApiUrl);
  } catch {
    return false;
  }
}

// ==================== Protobuf 解码 ====================

function readVarint(buffer, state) {
  let result = 0;
  let shift = 0;
  for (let i = 0; i < 10; i++) {
    if (state.pos >= buffer.length) return null;
    const byte = buffer[state.pos++];
    if (shift < 53) result += (byte & 0x7F) * (2 ** shift);
    if ((byte & 0x80) === 0) return result;
    shift += 7;
  }
  return null;
}

function parseProtobuf(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null;
  const state = { pos: 0 };
  const fields = [];
  let guard = 0;
  while (state.pos < buffer.length) {
    if (++guard > 2000) return null;
    const tag = readVarint(buffer, state);
    if (tag === null) return null;
    const no = Math.floor(tag / 8);
    const wire = tag & 0x07;
    if (no <= 0) return null;
    if (wire === 0) {
      const value = readVarint(buffer, state);
      if (value === null) return null;
      fields.push({ no, wire, value });
    } else if (wire === 1) {
      if (state.pos + 8 > buffer.length) return null;
      fields.push({ no, wire, value: buffer.subarray(state.pos, state.pos + 8) });
      state.pos += 8;
    } else if (wire === 2) {
      const length = readVarint(buffer, state);
      if (length === null || length < 0 || state.pos + length > buffer.length) return null;
      fields.push({ no, wire, value: buffer.subarray(state.pos, state.pos + length) });
      state.pos += length;
    } else if (wire === 5) {
      if (state.pos + 4 > buffer.length) return null;
      fields.push({ no, wire, value: buffer.subarray(state.pos, state.pos + 4) });
      state.pos += 4;
    } else {
      return null;
    }
  }
  return fields;
}

function printableAscii(buffer) {
  const value = buffer.toString('utf8').trim();
  if (!value || !/^[\x20-\x7E]+$/.test(value)) return '';
  return value;
}

function findField2String(fields, depth = 0) {
  if (!Array.isArray(fields) || depth > 6) return '';
  for (const field of fields) {
    if (field.no === 2 && field.wire === 2) {
      const value = printableAscii(field.value);
      if (value) return value;
    }
  }
  for (const field of fields) {
    if (field.wire === 2 && field.value.length > 0) {
      const nested = parseProtobuf(field.value);
      if (nested && nested.length) {
        const value = findField2String(nested, depth + 1);
        if (value) return value;
      }
    }
  }
  return '';
}

function extractField2(fields) {
  const nested = findField2String(fields);
  if (nested) return nested;
  for (const field of fields) {
    if (field.no === 2 && field.wire === 0) return String(field.value);
  }
  return '';
}

function collectCandidates(value, output, depth = 0) {
  if (depth > 6 || value === undefined || value === null) return;
  if (typeof value === 'string') {
    output.push(value);
    return;
  }
  if (Array.isArray(value)) {
    if (value.length && value.every(item => Number.isInteger(item) && item >= 0 && item <= 255)) {
      output.push(Buffer.from(value));
      return;
    }
    for (const item of value) collectCandidates(item, output, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    if (value.type === 'Buffer' && Array.isArray(value.data)) {
      output.push(Buffer.from(value.data));
      return;
    }
    for (const item of Object.values(value)) collectCandidates(item, output, depth + 1);
  }
}

function candidateToBuffer(candidate) {
  if (Buffer.isBuffer(candidate)) return candidate;
  if (typeof candidate !== 'string') return null;
  const raw = candidate.trim();
  if (!raw) return null;
  const compact = raw.replace(/^0x/i, '').replace(/\s+/g, '');
  if (compact.length >= 4 && compact.length % 2 === 0 && /^[0-9a-f]+$/i.test(compact)) {
    return Buffer.from(compact, 'hex');
  }
  if (raw.length >= 4 && raw.length % 4 === 0 && /^[a-z0-9+/=\r\n]+$/i.test(raw)) {
    const decoded = Buffer.from(raw, 'base64');
    if (decoded.length) return decoded;
  }
  return Buffer.from(raw, 'latin1');
}

function decodeCodeBuffer(buffer) {
  const fields = parseProtobuf(buffer);
  if (!fields || !fields.length) return '';
  return extractField2(fields);
}

/**
 * 解析取码服务响应并提取 Protobuf field 2。
 * 兼容 JSON 包装（data 为 hex/base64/字节数组）、hex/base64 文本和裸二进制 Protobuf。
 */
function decodeNapcatCodeResponse(rawBody) {
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody ?? '');
  const trimmed = body.toString('utf8').trim();
  if (!trimmed) return '';

  try {
    const json = JSON.parse(trimmed);
    if (json && typeof json === 'object' && !Array.isArray(json)) {
      const candidates = [];
      const preferred = ['data', 'hex', 'base64', 'buffer', 'payload', 'rsp', 'result', 'response', 'body', 'packet', 'raw', 'bytes'];
      for (const key of preferred) {
        if (Object.prototype.hasOwnProperty.call(json, key)) collectCandidates(json[key], candidates);
      }
      collectCandidates(json, candidates);
      for (const candidate of candidates) {
        const bin = candidateToBuffer(candidate);
        if (!bin) continue;
        const code = decodeCodeBuffer(bin);
        if (code) return code;
      }
      for (const key of ['field2', 'field_2', 'loginCode']) {
        if (typeof json[key] === 'string' && json[key].trim()) return json[key].trim();
      }
      return '';
    }
  } catch {
    // 不是 JSON 包装，继续按文本或裸 Protobuf 解析。
  }

  const fromText = decodeCodeBuffer(candidateToBuffer(trimmed));
  if (fromText) return fromText;
  return decodeCodeBuffer(body);
}

// ==================== NapCat / 取码服务客户端 ====================

function createNapcatClient({
  request = config => axios.request(config),
  qrcode = QRCode,
} = {}) {
  async function napcatCall(config, path, authorization, data, timeout = 15000) {
    const headers = { Accept: 'application/json' };
    if (authorization) headers.Authorization = authorization;
    let response;
    try {
      response = await request({
        method: 'POST',
        url: `${normalizeBaseUrl(config.napcatBase, 'NapCat 地址')}${path}`,
        headers,
        ...(data === undefined ? {} : { data }),
        timeout,
        maxRedirects: 0,
        proxy: false,
        maxContentLength: 2 * 1024 * 1024,
        maxBodyLength: 2 * 1024 * 1024,
        validateStatus: status => status >= 200 && status < 300,
      });
    } catch (error) {
      if (error && error.response) {
        throw failure('AUTH_FAILED');
      }
      throw failure('NAPCAT_UNREACHABLE');
    }
    let json = response?.data;
    if (typeof json === 'string') {
      try { json = JSON.parse(json); } catch { throw failure('AUTH_FAILED'); }
    }
    if (!json || typeof json !== 'object') throw failure('AUTH_FAILED');
    if (Number(json.code) !== 0) {
      const message = text(json.message || json.msg);
      if (/unauthor|token|credential/i.test(message)) throw failure('AUTH_FAILED');
      throw failure('FAILED');
    }
    return json;
  }

  async function login(config) {
    const token = text(config.napcatToken);
    if (!token) throw failure('AUTH_FAILED');
    const loginResponse = await napcatCall(config, '/api/auth/login', '', {
      hash: createHash('sha256').update(`${token}.napcat`).digest('hex'),
    });
    const credential = text(loginResponse.data?.Credential);
    if (!credential) throw failure('AUTH_FAILED');
    return `Bearer ${credential}`;
  }

  async function refreshQr(config, authorization) {
    const response = await napcatCall(config, '/api/QQLogin/RefreshQRcode', authorization, undefined, 20000);
    const info = response.data && typeof response.data === 'object' ? response.data : {};
    const qrcodeUrl = text(info.qrcodeurl || info.qrcodeUrl || info.qrCodeUrl);
    if (!qrcodeUrl) throw failure('QR_FAILED');
    let qrImage;
    try {
      qrImage = await qrcode.toDataURL(qrcodeUrl, { width: 320, margin: 1, errorCorrectionLevel: 'M' });
    } catch {
      throw failure('QR_FAILED');
    }
    if (typeof qrImage !== 'string' || !qrImage.startsWith('data:image/png;base64,')) {
      throw failure('QR_FAILED');
    }
    return { qrImage, qrcodeUrl };
  }

  function statusFromInfo(info) {
    const data = info && typeof info === 'object' ? info : {};
    if (data.isLogin === true && data.coreReady !== false) return 'confirmed';
    if (data.isLogin === true) return 'scanned';
    if (data.qrLoginAccepted === true || data.qrLoginAccepted === 1) return 'scanned';
    const phase = text(data.loginPhase).toLowerCase();
    if (/scanned|waiting_confirm|confirm|accepted/.test(phase)) return 'scanned';
    if (/expired|timeout/.test(phase)) return 'expired';
    if (/fail|error/.test(phase)) return 'failed';
    return 'waiting_scan';
  }

  async function checkStatus(config, authorization) {
    const response = await napcatCall(config, '/api/QQLogin/CheckLoginStatus', authorization, undefined, 10000);
    return statusFromInfo(response.data);
  }

  async function restart(config, authorization) {
    let response;
    try {
      response = await request({
        method: 'POST',
        url: `${normalizeBaseUrl(config.napcatBase, 'NapCat 地址')}/api/Process/Restart`,
        headers: { Accept: 'application/json', ...(authorization ? { Authorization: authorization } : {}) },
        timeout: 8000,
        maxRedirects: 0,
        proxy: false,
        maxContentLength: 256 * 1024,
        maxBodyLength: 256 * 1024,
        validateStatus: status => status >= 200 && status < 300,
      });
    } catch (error) {
      // NapCat 执行重启时可能直接断开连接，这属于重启指令已送达。
      if (error?.code === 'ECONNRESET' || error?.code === 'EPIPE'
        || /socket hang up|econnreset/i.test(String(error?.message || ''))) {
        return true;
      }
      return false;
    }
    let json = response?.data;
    if (typeof json === 'string' && json.trim()) {
      try { json = JSON.parse(json); } catch { json = null; }
    }
    if (json && typeof json === 'object') {
      return json.code === undefined || Number(json.code) === 0;
    }
    return response?.status >= 200 && response?.status < 300;
  }

  async function getCode(config) {
    const base = normalizeBaseUrl(config.packetBase, '取码服务地址');
    const token = text(config.packetToken);
    const cmd = text(config.packetCmd) || DEFAULT_NAPCAT_LOGIN_CONFIG.packetCmd;
    const data = text(config.packetData).replace(/\s+/g, '') || DEFAULT_NAPCAT_LOGIN_CONFIG.packetData;
    if (!token || !cmd || !/^[0-9a-f]+$/i.test(data) || data.length % 2 !== 0) {
      throw failure('DISABLED');
    }
    const url = new URL(`${base}/send_packet`);
    url.searchParams.set('access_token', token);
    url.searchParams.set('cmd', cmd);
    url.searchParams.set('data', data);
    let response;
    try {
      response = await request({
        method: 'GET',
        url: url.href,
        headers: { Accept: '*/*' },
        timeout: 30000,
        maxRedirects: 0,
        proxy: false,
        responseType: 'arraybuffer',
        maxContentLength: 4 * 1024 * 1024,
        validateStatus: status => status >= 200 && status < 300,
      });
    } catch {
      throw failure('PACKET_FAILED');
    }
    return decodePacketBody(response?.data);
  }

  function decodePacketBody(body) {
    if (body instanceof ArrayBuffer) body = Buffer.from(body);
    else if (ArrayBuffer.isView(body)) body = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    else if (typeof body === 'string') body = Buffer.from(body, 'utf8');
    if (!Buffer.isBuffer(body) || !body.length) throw failure('CODE_FAILED');
    const code = decodeNapcatCodeResponse(body);
    if (!code || code.length > 512 || !/^[\x20-\x7E]+$/.test(code)) throw failure('CODE_FAILED');
    return code;
  }

  async function getHttpApiCode(config) {
    let url = '';
    try {
      url = normalizeHttpApiUrl(config.httpApiUrl);
    } catch {
      url = '';
    }
    if (!url || config.httpApiEnabled !== true) {
      throw Object.assign(new Error('HTTPAPI 取码未启用或地址无效'), { code: 'HTTP_API_DISABLED' });
    }
    let response;
    try {
      response = await request({
        method: 'GET',
        url,
        headers: { Accept: '*/*' },
        timeout: 30000,
        maxRedirects: 0,
        proxy: false,
        responseType: 'arraybuffer',
        maxContentLength: 4 * 1024 * 1024,
        validateStatus: status => status >= 200 && status < 300,
      });
    } catch {
      throw Object.assign(new Error('HTTPAPI 取码请求失败，请检查地址和网络'), { code: 'HTTP_API_FAILED' });
    }
    return decodePacketBody(response?.data);
  }

  return { login, refreshQr, checkStatus, getCode, getHttpApiCode, restart };
}

// ==================== 扫码任务管理 ====================

function createNapcatQqLoginManager({
  store,
  client = createNapcatClient(),
  now = Date.now,
  schedule = (fn, ms) => setTimeout(fn, ms),
  unschedule = timer => clearTimeout(timer),
} = {}) {
  const jobs = new Map();

  function config() {
    const value = store.getNapcatLoginConfig();
    return { ...DEFAULT_NAPCAT_LOGIN_CONFIG, ...(value || {}) };
  }

  function enabled() {
    return isConfigured(config());
  }

  function release(job) {
    if (job.timer) unschedule(job.timer);
    job.timer = null;
    jobs.delete(job.id);
  }

  function arm(job) {
    if (job.timer) unschedule(job.timer);
    job.timer = schedule(() => {
      job.timer = null;
      if (jobs.get(job.id) === job) jobs.delete(job.id);
    }, Math.max(1, job.expiresAt - now()));
    job.timer?.unref?.();
  }

  function owned(owner, id) {
    if (!text(owner) || !text(id)) throw failure('NOT_FOUND');
    const job = jobs.get(id);
    if (!job || job.owner !== owner) throw failure('NOT_FOUND');
    if (now() >= job.expiresAt) {
      release(job);
      throw failure('EXPIRED');
    }
    return job;
  }

  function view(job) {
    return {
      taskId: job.id,
      status: job.status,
      qrImage: job.qrImage,
      expiresAt: job.expiresAt,
    };
  }

  return {
    config,
    enabled,
    async create(owner) {
      if (!text(owner)) throw failure('NOT_FOUND');
      const current = config();
      if (!isConfigured(current)) throw failure('DISABLED');
      // 每个用户只保留一个活动扫码任务；重新获取二维码会自动替换旧任务。
      for (const job of [...jobs.values()]) {
        if (job.owner === owner) release(job);
      }
      const authorization = await client.login(current);
      const { qrImage, qrcodeUrl } = await client.refreshQr(current, authorization);
      const job = {
        id: randomUUID(),
        owner,
        config: { ...current },
        authorization,
        qrImage,
        qrcodeUrl,
        status: 'waiting_scan',
        expiresAt: now() + TASK_TTL,
        lastPoll: -Infinity,
        inFlight: false,
        codeRequested: false,
      };
      jobs.set(job.id, job);
      arm(job);
      return view(job);
    },
    async status(owner, id) {
      const job = owned(owner, id);
      if (job.inFlight) throw failure('BUSY');
      if (job.codeRequested) throw failure('BUSY');
      if (now() - job.lastPoll < 500) throw failure('WAIT');
      job.lastPoll = now();
      job.inFlight = true;
      try {
        const status = await client.checkStatus(job.config, job.authorization);
        if (!jobs.has(job.id) || now() >= job.expiresAt) throw failure('EXPIRED');
        job.status = status;
        if (['expired', 'failed'].includes(status)) {
          // 保留短时终态一次，随后由 TTL 清理。
        }
        return view(job);
      } finally {
        job.inFlight = false;
      }
    },
    async code(owner, id) {
      const job = owned(owner, id);
      if (job.inFlight) throw failure('BUSY');
      if (job.status !== 'confirmed') throw failure('UNCONFIRMED');
      if (job.codeRequested) throw failure('BUSY');
      job.codeRequested = true;
      job.inFlight = true;
      try {
        const code = await client.getCode(job.config);
        let napcatRestart = false;
        try {
          napcatRestart = (await client.restart(job.config, job.authorization)) === true;
        } catch {
          napcatRestart = false;
        }
        release(job);
        return { code, nickname: '', napcatRestart };
      } catch (error) {
        job.codeRequested = false;
        throw error;
      } finally {
        job.inFlight = false;
      }
    },
    async cancel(owner, id) {
      const job = owned(owner, id);
      release(job);
      return { cancelled: true };
    },
  };
}

module.exports = {
  DEFAULT_NAPCAT_LOGIN_CONFIG,
  TASK_TTL,
  parseProtobuf,
  extractField2,
  decodeNapcatCodeResponse,
  normalizeHttpApiUrl,
  sanitizeNapcatConfigInput,
  sanitizeAccountHttpApiConfig,
  isConfigured,
  isAccountHttpApiConfigured,
  createNapcatClient,
  createNapcatQqLoginManager,
  safeError,
};
