'use strict';

// Read only the two literal fields of the QR response. Never evaluate the page,
// or search arbitrary HTML / script fragments for what looks like a grant.
const STATUS = new Map([
  ['408', 'waiting'], ['404', 'scanned'], ['403', 'cancelled'], ['402', 'expired'], ['405', 'authorized'],
]);

function failure(kind, message, status) {
  return Object.assign(new Error(`${message  }，请刷新二维码后重新扫码`), {
    wxStage: 'qr_poll', wxFailure: `poll_${  kind}`,
    ...(status ? { pollStatus: Number(status) } : {}),
  });
}

function parseQrPoll(bytes) {
  if (bytes.length > 8192) throw failure('oversize', '微信扫码状态响应过长');
  const text = bytes.toString('utf8').trim();
  if (!text) throw failure('empty', '微信未返回扫码状态');
  if (text.startsWith('<')) throw failure('page', '微信扫码状态请求返回了网页');
  if (/^(?:window\s*\.\s*)?wx_errcode\s*=\s*['"]?\d{0,2}$/.test(text))
    throw failure('incomplete', '微信扫码状态响应不完整');

  // Check each field before constructing the result. In particular, duplicate
  // JSON keys cannot silently replace an earlier cancellation with a grant.
  const json = text.startsWith('{') && text.endsWith('}');
  const entries = json ? text.slice(1, -1).split(',')
    : text.split(/;|[\r\n](?=[ \t]*(?:window\s*\.\s*)?wx_(?:errcode|code)\s*=)/).filter(s => s.trim());
  const fields = new Map();
  for (const entry of entries) {
    const match = json
      ? /^"(wx_errcode|wx_code)"\s*:\s*("[^"\\\r\n]*"|\d{3})$/.exec(entry.trim())
      : /^(?:window\s*\.\s*)?(wx_errcode|wx_code)\s*=\s*("[^"\\\r\n]*"|'[^'\\\r\n]*'|\d{3})$/.exec(entry.trim());
    if (!match) throw failure('format', '无法识别微信扫码状态格式');
    const [, name, value] = match;
    if (fields.has(name)) throw failure('conflict', '微信扫码状态重复');
    const quoted = value.startsWith('"') || value.startsWith("'");
    if (!quoted && name !== 'wx_errcode') throw failure('format', '微信授权字段格式异常');
    fields.set(name, quoted ? value.slice(1, -1) : value);
  }
  const status = fields.get('wx_errcode');
  const code = fields.get('wx_code');
  if (!/^[1-9]\d{2}$/.test(status || '')) throw failure('format', '缺少有效的微信扫码状态');
  const state = STATUS.get(status);
  if (state === 'authorized') {
    if (!code || !/^[\w.~+/=-]{1,512}$/.test(code))
      throw failure('invalid_grant', '微信扫码确认信息不完整');
    return { state, code };
  }
  if (code) throw failure('conflict', '微信扫码状态与授权信息不一致');
  if (!state) throw failure('unknown_status', '微信返回了暂不支持的扫码状态', status);
  return { state };
}

module.exports = { parseQrPoll };
