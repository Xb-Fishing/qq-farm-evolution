'use strict';

const axios = require('axios');

const actionPattern = /\/(send_(?:private_|group_)?msg)\/?$/;
const qqChannels = new Set(['gocqhttp', 'onebot']);
const isHttpReminder = channel => channel === 'webhook' || qqChannels.has(channel);
const text = value => String(value ?? '').trim();

class DeliveryConfigError extends Error {}

function check(condition, message) {
  if (!condition) throw new DeliveryConfigError(message);
}

function unique(query, key) {
  const values = [...new Set(query.getAll(key).map(text).filter(Boolean))];
  check(values.length < 2, '接口地址中有冲突的参数，请只保留一个接收目标和一个访问令牌');
  return values[0] || '';
}

// Keep the original Webhook JSON contract unless the URL names a OneBot action.
// A pre-existing Go-cqhttp/OneBot configuration may keep the entire URL in token.
function prepareDelivery(input) {
  const channel = text(input.channel).toLowerCase();
  if (!isHttpReminder(channel)) return input;
  let endpoint = text(input.endpoint);
  let token = text(input.token);
  if (qqChannels.has(channel) && /^https?:\/\//i.test(token)) {
    endpoint = token;
    token = '';
  }
  check(endpoint, '请填写接口地址');
  let url;
  try { url = new URL(endpoint); } catch { throw new DeliveryConfigError('接口地址格式错误'); }
  check(['http:', 'https:'].includes(url.protocol) && url.hostname && !url.username && !url.password
    && !url.hash, '接口地址须为 HTTP 或 HTTPS，且不能含登录信息或片段');
  const action = url.pathname.match(actionPattern)?.[1];
  const webhookTokenMode = input.webhookTokenMode === 'bearer' ? 'bearer' : 'body';
  if (channel === 'webhook' && !action) {
    return { ...input, channel, endpoint, token, webhookTokenMode };
  }

  const query = url.searchParams;
  const legacy = unique(query, 'access_token');
  check(!legacy || !token || legacy === token, '访问令牌冲突，请从接口地址中移除 access_token');
  token = token || legacy;
  check(!/[\r\n]/.test(token), '访问令牌含换行符');
  const user = unique(query, 'user_id');
  const group = unique(query, 'group_id');
  const recipient = text(input.goCqHttpBotQq);
  const match = recipient.match(/^(?:(group_id|user_id)=)?([1-9]\d*)$/);
  check(!recipient || match, '请填写有效的接收 QQ 号或群号');
  const number = match?.[2] || user || group;
  check(/^[1-9]\d*$/.test(number) && Number.isSafeInteger(Number(number)), '请填写接收 QQ 号或群号');
  check((!user || user === number) && (!group || group === number), '接口地址和接收号码不一致');
  const types = [
    text(input.goCqHttpTarget), unique(query, 'message_type'),
    user && 'private', group && 'group',
    match?.[1] && (match[1] === 'group_id' ? 'group' : 'private'),
    action === 'send_group_msg' && 'group', action === 'send_private_msg' && 'private',
  ].filter(Boolean);
  const target = types[0] || 'private';
  check(['private', 'group'].includes(target) && types.every(type => type === target),
    '私聊与群聊设置冲突，请核对接口地址和接收类型');
  // Never put the access token, previous message, or a second recipient in the URL.
  for (const key of ['access_token', 'message_type', 'user_id', 'group_id', 'message', 'auto_escape']) {
    if (query.has(key)) query.delete(key);
  }
  return { ...input, channel, endpoint: url.href, token, goCqHttpTarget: target, goCqHttpBotQq: number };
}

function failure(msg) {
  return { ok: false, code: 'error', msg };
}

async function sendHttpReminder(input, parseResult) {
  let config;
  try {
    config = prepareDelivery(input);
  } catch (err) {
    return failure(err instanceof DeliveryConfigError ? err.message : '请检查推送配置');
  }
  const { endpoint, token, title, content, goCqHttpTarget: target } = config;
  const url = new URL(endpoint);
  let action = url.pathname.match(actionPattern)?.[1];
  if (!action && qqChannels.has(config.channel)) {
    action = `send_${  target  }_msg`;
    url.pathname = `${url.pathname.replace(/\/+$/, '')  }/${  action}`;
  }
  const bearer = action || config.webhookTokenMode === 'bearer';
  const headers = token && bearer ? { Authorization: `Bearer ${  token}` } : {};
  const body = action ? {
    [target === 'group' ? 'group_id' : 'user_id']: Number(config.goCqHttpBotQq),
    ...(action === 'send_msg' ? { message_type: target } : {}),
    message: `${title  }\n${  content}`,
    auto_escape: true,
  } : { title, content, ...(token && !bearer ? { token } : {}) };

  let response;
  try {
    response = await axios.post(url.href, body, {
      headers, timeout: 10000, maxRedirects: 0, maxContentLength: 256 * 1024,
      validateStatus: () => true,
    });
  } catch {
    return failure('推送请求未获有效响应，请检查网络和接口地址');
  }
  const { status, data } = response;
  if (status < 200 || status >= 300) {
    return failure(`推送接口返回 HTTP ${  status  }${[401, 403].includes(status) ? '，请检查访问令牌' : ''}`);
  }
  // A transport success alone does not confirm delivery. Never echo an untrusted
  // response or an axios exception back to the browser or to the runtime log.
  if (action || data?.retcode != null) {
    const code = String(data?.retcode ?? '');
    if (code !== '0' || (data?.status != null && data.status !== 'ok')
      || data?.error || data?.success === false || data?.ok === false) {
      return failure(`QQ 消息未获成功回执${  /^-?\d{1,6}$/.test(code) ? `，返回码 ${  code}` : ''}`);
    }
  } else if (!parseResult(data).ok || (typeof data === 'string' && /^\s*</.test(data))
    || (data?.code != null && !['0', '200', '204', 'ok', 'success'].includes(String(data.code).toLowerCase()))) {
    return failure('Webhook 接口返回发送失败');
  }
  return { ok: true, code: 'ok', msg: '发送成功' };
}

module.exports = { isHttpReminder, prepareDelivery, sendHttpReminder, DeliveryConfigError };
