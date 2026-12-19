'use strict';
const path = require('node:path');
const { installedVersion } = require('./program-version');
/**
 * 跨 Worker 传输的操作错误元数据（无状态白名单校验，2026-10-30 奶茶 502 定位修复）。
 *
 * 旧通道只回传 error 字符串：network.js 预算闸门在 WS.send 前抛出的结构化拒绝
 * （isGovernedRejection + governedReason）与调用阶段在 Worker→manager 一跳全部
 * 丢失，路由层只能统一 502。以下分类使用白名单、零状态、零序列化
 * 任意属性：
 * 1. 严格「本地预算零发送」拒绝校验（budget_total/budget_method，且不与
 *    business/服务端业务码/结果未知标记冲突）——只有结构上可证未交给传输层的
 *    拒绝才允许升级为 429 语义，普通错误一律维持原样；
 * 2. 有限 stage（list/group/precondition/write）校验：由 milk-tea 服务在真实
 *    读取/写入点附着，读 Operate 不允许标 write；
 * 3. 严格服务端业务错误校验（真布尔标记 + 非零十进制整数码）——好友预检查
 *    的兼容放行判定与诊断分类共用，不放宽到文案匹配。
 * 4. 背包与游历只还原各自的有限错误类别。
 */

const BUDGET_REASONS = new Set(['budget_total', 'budget_method', 'budget_friend']);
const BUDGET_STAGES = new Set(['list', 'group', 'precondition', 'write']);

// 只允许背包出售的已知业务错误穿过 Worker 边界。
const BAG_SALE_STATUS = Object.freeze({
  COMMERCE_ARGS: 400,
  COMMERCE_OWNER: 409, COMMERCE_BUSY: 409, COMMERCE_PENDING: 409, COMMERCE_STALE: 409,
  COMMERCE_QUOTE_CHANGED: 409, COMMERCE_PAUSED: 409, COMMERCE_REJECTED: 409, COMMERCE_UNKNOWN: 409,
  COMMERCE_NOT_SELLABLE: 422,
  COMMERCE_JOURNAL: 503, COMMERCE_PERSIST: 503,
});
function bagSaleErrorStatus(code) {
  return typeof code === 'string' && Object.hasOwn(BAG_SALE_STATUS, code) ? BAG_SALE_STATUS[code] : null;
}

/** 严格本地预算拒绝：null = 不是（含任何冲突标记的普通/业务/未知错误）。 */
function strictBudgetRejection(error) {
  if (!error || typeof error !== 'object') return null;
  if (error.isGovernedRejection !== true || !BUDGET_REASONS.has(error.governedReason)) return null;
  // 与 business / 服务端业务码 / 结果未知任一并存即不可证明零发送，不认。
  if ((error.business !== undefined && error.business !== false) || (error.isServerBusinessError !== undefined && error.isServerBusinessError !== false)) return null;
  if (error.serverErrorCode != null || (error.unknown !== undefined && error.unknown !== false) || error.code != null) return null;
  const stage = BUDGET_STAGES.has(error.milkTeaStage) ? error.milkTeaStage : '';
  return { reason: error.governedReason, ...(stage ? { stage } : {}) };
}

/** Worker 收集侧：仅白名单字段，任何附加属性（stack/cause/参数）不进入元数据。 */
function collectOperationErrorMeta(error) {
  const rejection = strictBudgetRejection(error);
  if (rejection) return { governed: true, ...rejection };
  return BUDGET_STAGES.has(error?.milkTeaStage) ? { stage: error.milkTeaStage } : null;
}

// Only a known local precondition or a proven read refusal can be relayed.
// Never suggest a retry for an operation whose outcome is unknown.
const version = installedVersion(path.resolve(__dirname, '../../..'));
const diagnosticDetails = version ? `版本 ${version} 和诊断码` : '程序版本和诊断码';
const TRAVEL_SECTIONS = Object.freeze({
  FORMAT: '文件版本不兼容，请核对生成该记录的程序版本',
  OWNER: '记录归属与当前账号不符，请核对账号和数据目录',
  REVISION: '修订号异常，不能覆盖已有记录',
  POLICY: '托管选项无法恢复',
  ORDERS: '存在无法识别的操作记录，禁止重复提交',
  GOLD: '金币额度与扣款记录不一致，禁止重复补购',
  GUARD: '换岗记录不完整，禁止重复换岗',
  CONTACTS: '同游冷却记录异常，禁止重复响应邀请',
  POSTCARDS: '明信片或碎片记录不完整，禁止重复收发和兑换',
  REWARDS: '奖励领取记录不完整，禁止重复领取',
  HISTORY: '日记记录异常',
});
const TRAVEL_ERRORS = Object.freeze({
  COMMERCE_OWNER: [409, '账号连接已变化，请刷新行程'],
  COMMERCE_BUSY: [409, '另一笔操作正在处理，请稍后刷新'],
  TRAVEL_STALE: [409, '行程、行囊或账号已变化，请刷新后重新确认'],
  TRAVEL_CURSOR: [400, '日记页码无效，请从第一页重新查看'],
  TRAVEL_READ_LIMIT: [429, '本次查询未发出，稍后刷新即可'],
  TRAVEL_READ_REFUSED: [409, '当前无法读取游历信息，请稍后刷新'],
  FEATURE_JOURNAL_INVALID: [503, `游历操作记录格式校验失败，已暂停操作。请保留原记录并反馈${diagnosticDetails} FEATURE_JOURNAL_INVALID`],
  FEATURE_JOURNAL_UNREADABLE: [503, `游历操作记录无法读取，已暂停操作。请保留原记录并反馈${diagnosticDetails} FEATURE_JOURNAL_UNREADABLE`],
});

function isFeatureJournalReadError(error) {
  return error?.code === 'FEATURE_JOURNAL_INVALID' || error?.code === 'FEATURE_JOURNAL_UNREADABLE';
}

function travelPanelError(code) {
  if (typeof code !== 'string') return null;
  const prefix = 'FEATURE_JOURNAL_INVALID/';
  if (code.startsWith(prefix)) {
    const section = code.slice(prefix.length);
    if (!Object.hasOwn(TRAVEL_SECTIONS, section)) return null;
    return { status: 503, code: 'FEATURE_JOURNAL_INVALID',
      message: '游历操作记录格式校验失败，已暂停操作。' + TRAVEL_SECTIONS[section]
        + '。请保留原记录，只需反馈' + diagnosticDetails + ' ' + code + '，请勿上传账号文件。' };
  }
  if (!Object.hasOwn(TRAVEL_ERRORS, code)) return null;
  const [status, message] = TRAVEL_ERRORS[code];
  return { status, message };
}

function collectTravelErrorMeta(method, error) {
  if (!error || error.unknown === true || error.business === true) return null;
  if (method.startsWith('get')) {
    if (strictBudgetRejection(error)) return { travelCode: 'TRAVEL_READ_LIMIT' };
    if (strictServerBusinessError(error)) return { travelCode: 'TRAVEL_READ_REFUSED' };
  }
  if (error.isGovernedRejection || error.isServerBusinessError || error.serverErrorCode != null) return null;
  if (error.code === 'FEATURE_JOURNAL_INVALID' && typeof error.section === 'string'
    && Object.hasOwn(TRAVEL_SECTIONS, error.section)) return { travelCode: error.code + '/' + error.section };
  if (isFeatureJournalReadError(error)
    || ['COMMERCE_OWNER', 'COMMERCE_BUSY', 'TRAVEL_STALE', 'TRAVEL_CURSOR'].includes(error.code)) {
    return { travelCode: error.code };
  }
  return null;
}

/** manager 还原侧：IPC 值原样来自不可信通道，逐字段重新白名单校验。 */
function normalizeOperationErrorMeta(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
  if (Object.hasOwn(meta, 'travelCode')) {
    return Object.keys(meta).length === 1 && travelPanelError(meta.travelCode) ? { travelCode: meta.travelCode } : null;
  }
  if (Object.hasOwn(meta, 'bagSaleCode')) {
    return Object.keys(meta).length === 1 && bagSaleErrorStatus(meta.bagSaleCode) ? { bagSaleCode: meta.bagSaleCode } : null;
  }
  if (meta.governed === undefined && meta.reason === undefined) {
    return BUDGET_STAGES.has(meta.stage) ? { stage: meta.stage } : null;
  }
  if (meta.governed !== true || !BUDGET_REASONS.has(meta.reason)) return null;
  if ((meta.business !== undefined && meta.business !== false) || (meta.isServerBusinessError !== undefined && meta.isServerBusinessError !== false) || meta.serverErrorCode != null || meta.code != null || (meta.unknown !== undefined && meta.unknown !== false)) return null;
  if (meta.stage !== undefined && !BUDGET_STAGES.has(meta.stage)) return null;
  return { governed: true, reason: meta.reason, ...(BUDGET_STAGES.has(meta.stage) ? { stage: meta.stage } : {}) };
}

/** 把校验通过的元数据还原到 manager 侧重建的 Error 上；失败返回 null 不改错误。 */
function applyOperationErrorMeta(error, meta) {
  const normalized = normalizeOperationErrorMeta(meta);
  if (!normalized || !error || typeof error !== 'object') return null;
  if (normalized.travelCode) error.travelCode = normalized.travelCode;
  if (normalized.bagSaleCode) error.code = normalized.bagSaleCode;
  if (normalized.governed === true) {
    error.isGovernedRejection = true;
    error.governedReason = normalized.reason;
  }
  if (normalized.stage) error.milkTeaStage = normalized.stage;
  return normalized;
}

/**
 * 严格服务端业务错误（network.js 唯一构造点的结构化标记）：
 * 必须 isServerBusinessError === true 且 serverErrorCode 为非零十进制整数
 * （number 或全数字字符串；"0x10"/"1e2"/" 42"/小数/超安全整数一律不认）。
 */
function strictServerBusinessError(error) {
  if (!error || typeof error !== 'object' || error.isServerBusinessError !== true || error.isGovernedRejection === true || error.unknown === true) return null;
  const raw = error.serverErrorCode;
  const parsed = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
  if (typeof parsed !== 'number' || !Number.isSafeInteger(parsed) || parsed <= 0) return null;
  return { code: parsed };
}

// 队列已满在交给传输层之前返回。常驻会话保留该布尔标记，不转发 outcome。
// 有业务、超时或未知等冲突证据时不能仅凭标记解除本次预占。
function classifyWriteFailure(error) {
  if (!error || typeof error !== 'object' || (error.unknown !== undefined && error.unknown !== false)
    || (error.outcome !== undefined && error.outcome !== 'not_sent')) return { unknown: true };
  if (strictBudgetRejection(error)) return { unsent: true };
  if (error.isLocalRequestRejection === true) {
    if ((error.outcome === 'not_sent' || error.code == null)
      && (error.business === undefined || error.business === false)
      && (error.isGovernedRejection === undefined || error.isGovernedRejection === false)
      && (error.isServerBusinessError === undefined || error.isServerBusinessError === false)
      && error.serverErrorCode == null) return { unsent: true };
    return { unknown: true };
  }
  const rejected = strictServerBusinessError(error);
  return rejected && error.outcome === undefined ? { rejected: rejected.code } : { unknown: true };
}

module.exports = {
  classifyWriteFailure,
  collectTravelErrorMeta,
  travelPanelError,
  isFeatureJournalReadError,
  bagSaleErrorStatus,
  strictBudgetRejection,
  collectOperationErrorMeta,
  normalizeOperationErrorMeta,
  applyOperationErrorMeta,
  strictServerBusinessError,
  BUDGET_STAGES: [...BUDGET_STAGES],
};
