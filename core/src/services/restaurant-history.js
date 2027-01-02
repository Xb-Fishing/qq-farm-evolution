'use strict';

const { day } = require('./restaurant-tasks');

const labels = {
  tasks: '任务奖励', active: '活跃奖励', clean: '打扫餐厅', opening: '开业大吉', pass: '爆单计划',
  reunion: '餐厅相聚', restock: '补货', replace: '换菜', trial: '试菜', research: '研发',
  friendClean: '帮忙打扫', mooch: '偷吃', study: '派遣偷师', recall: '收回偷师', hire: '雇佣员工',
};
const amounts = ['paid', 'coins', 'xp'];
const outcomes = ['confirmed', 'rejected', 'checked', 'reconciled'];
const limit = 60;
const laneNames = { tasks: '任务', menu: '菜品', events: '活动', staff: '员工', friends: '好友', study: '偷师' };
const reasons = {
  done: '已取得操作回执', pending: '回执待核对，已暂停重复操作', rejected: '本次请求未执行',
  reconciled: '已核对当前状态，未重发', reviewing: '证据不足，保留待核对记录',
  roster: '未找到当前可访问的好友', quiet: '请核对好友互动开关和静默时段',
  budget: '请求额度暂时不足，稍后再查', wallet: '余额不足或未确认，请检查保留额',
  summary: '好友名单未明确返回偷吃资格。本轮未进店，可关闭名单筛选后逐店确认',
  empty: '本轮没有符合条件的操作', paused: '未能确认当前状态，等待下轮检查',
  friendCleanPaused: '回执未显示获得经验，今天已暂停自动帮扫',
  moochPaused: '今天已暂停自动偷吃，请核对回执或风险提示',
  mooch: '今日已尝试自动偷吃', cooldown: '条件未满足，请核对托管项目、额度和最近回执',
  preview: '已查余额，下一轮会重新核对偷师报价', waiting: '正在学习，等待结算条件',
  manual: '手动派遣或外部任务，需手动确认学费', recall: '未开启自动收回',
  tuition: '需核对偷师学费、结算条件和单笔上限',
  staff: '没有符合岗位目标、名额和工资上限的员工',
};

// One latest check per lane. A skipped patrol never becomes a business receipt.
function check(data, view, code, at) {
  if (!Object.hasOwn(laneNames, view) || !Object.hasOwn(reasons, code)) return;
  data.history.checks[view] = { code, at };
}

function skipped(data, ctx, result) {
  if (ctx.view === 'study') {
    if (result.readyToRecall && !data.policy.recall) return 'recall';
    if (result.actions.some(a => a.kind === 'recall' && a.cost) && !data.studyPlan?.automatic) return 'manual';
    if (result.studyWaiting) return 'waiting';
    if (result.tuitionRequired && !result.actions.length) return 'tuition';
  }
  if (ctx.view === 'friends' && data.policy.mooch) {
    if (data.moochPaused) return 'moochPaused';
    if (data.moochUsed && !data.policy.moochRepeat) return 'mooch';
  }
  if (ctx.view === 'staff' && !result.actions.length) return 'staff';
  return result.actions.length ? 'cooldown' : 'empty';
}


function valid(row, first, last) {
  return row && Object.hasOwn(labels, row.action) && typeof row.automatic === 'boolean'
    && /^\d{4}-\d\d-\d\d$/.test(row.day) && row.day >= first && row.day <= last
    && amounts.every(key => /^\d{1,32}$/.test(row[key]));
}

function prune(data) {
  const first = day(Date.parse(`${data.day}T00:00:00+08:00`) - 6 * 86400000);
  const { entries = [], recent = [], checks = {} } = data.history || {};
  const today = Date.parse(`${data.day}T00:00:00+08:00`);
  const keep = row => valid(row, first, data.day);
  data.history = {
    checks: Object.fromEntries(Object.keys(laneNames).filter(view => Number.isSafeInteger(checks?.[view]?.at)
      && checks[view].at >= Date.parse(`${first}T00:00:00+08:00`) && Object.hasOwn(reasons, checks[view].code)
      && (checks[view].at >= today || !['mooch', 'moochPaused', 'friendCleanPaused'].includes(checks[view].code)))
      .map(view => [view, checks[view]])),
    entries: Array.isArray(entries) ? entries.filter(row => keep(row)
      && outcomes.every(k => Number.isSafeInteger(row[k]) && row[k] >= 0)) : [],
    recent: Array.isArray(recent) ? recent.filter(row => keep(row) && typeof row.id === 'string'
      && Number.isSafeInteger(row.at) && Number.isSafeInteger(row.updatedAt)
      && [...outcomes, 'pending', 'expired'].includes(row.status)).slice(0, limit) : [],
  };
}

function snapshot(data) {
  // Expose only the small accounting vocabulary. No staff, friend, quote or operation identifiers.
  const common = ({ day, action, automatic, paid, coins, xp }) => ({ day, action, label: labels[action], automatic, paid, coins, xp });
  return {
    day: data.day,
    checks: Object.entries(data.history.checks).map(([view, row]) => ({
      view, label: laneNames[view], at: row.at, message: reasons[row.code],
    })).sort((a, b) => b.at - a.at),
    entries: data.history.entries.map(row => ({ ...common(row), confirmed: row.confirmed, rejected: row.rejected,
      checked: row.checked, reconciled: row.reconciled })),
    recent: data.history.recent.map(row => ({ ...common(row), at: row.at, updatedAt: row.updatedAt, status: row.status })),
  };
}

// The enclosing ledger atomically saves both the reservation and the accounting
// transition. A fresh read, an expired quote or a replay cannot manufacture an income.
function record(data, ticket, status, at, rewards) {
  const { id, action, automatic } = ticket;
  if (!id || !Object.hasOwn(labels, action) || ticket.accounted) return; // No backfill of pre-history tickets.
  const date = day(ticket.at);
  if (date < day(Date.parse(`${data.day}T00:00:00+08:00`) - 6 * 86400000)) return;
  const stats = { paid: '0', coins: '0', xp: '0' };
  if (status === 'confirmed') {
    stats.paid = String(ticket.cost);
    for (const item of rewards || []) {
      const key = String(item?.id) === '1034' ? 'coins' : String(item?.id) === '1104' ? 'xp' : '';
      if (key && /^[1-9]\d{0,18}$/.test(item.count)) stats[key] = String(BigInt(stats[key]) + BigInt(item.count));
    }
  }
  const { recent, entries } = data.history;
  const index = recent.findIndex(row => row.id === id);
  if (index >= 0) recent.splice(index, 1);
  recent.unshift({ day: date, id, action, automatic, at: ticket.at, updatedAt: at, status, ...stats });
  if (recent.length > limit) recent.length = limit;
  if (!outcomes.includes(status)) return;
  ticket.accounted = true;
  let group = entries.find(row => row.day === date && row.action === action && row.automatic === automatic);
  if (!group) {
    group = { day: date, action, automatic, confirmed: 0, rejected: 0, reconciled: 0, checked: 0, paid: '0', coins: '0', xp: '0' };
    entries.push(group);
  }
  group[status]++;
  for (const key of amounts) group[key] = String(BigInt(group[key]) + BigInt(stats[key]));
}

function event(ticket, result, at) {
  const checked = result === 'reconciled' || result === 'checked';
  return { event: checked ? '餐厅核对' : ticket.automatic ? '餐厅托管' : '餐厅操作', result,
    action: ticket.action, ...(ticket.id && { actionReceipt: { id: ticket.id, at: checked ? at : ticket.at } }) };
}

module.exports = { prune, snapshot, record, event, check, skipped };
