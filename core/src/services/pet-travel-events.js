'use strict';

const { randomUUID } = require('node:crypto');

// Keep the action name and receipt in the same account journal as the result.
// Never copy server text, friends, card references or balances into the event.
const labels = Object.freeze({
  travel_album: '宠物游历：领取明信片图册奖励',
  travel_pass: '川蜀纪行：领取免费档奖励',
  travel_bonus: '川蜀纪行：领取进阶档奖励',
  travel_combined: '川蜀纪行：领取免费档和进阶档奖励',
  travel_initial: '宠物游历：领取初始行囊',
  travel_letter: '宠物游历：领取来信奖励',
  travel_settle: '宠物游历：领取归家结算奖励',
  travel_start: '宠物游历：装好行囊出发',
  travel_join: '宠物游历：接受同游邀请并出发',
  travel_buy: '宠物游历：购买行囊补给',
  travel_invite: '宠物游历：发出同游邀请',
  travel_unlockCard: '宠物游历：使用碎片解锁明信片',
  travel_giftCard: '宠物游历：赠送明信片',
  travel_askCard: '宠物游历：发出求卡请求',
  travel_claimCard: '宠物游历：收取赠卡',
  travel_fragments: '宠物游历：收取重复明信片的碎片奖励',
  travel_agreeCard: '宠物游历：同意求卡并赠送明信片',
  travel_declineCard: '宠物游历：谢绝求卡',
  travel_markCards: '宠物游历：将新明信片标为已读',
});

// An empty success response can still need a separate stock, trip or inbox
// check. Persist its time before reading, without treating it as a result.
function rememberReply(ctx, hold, reply) {
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return;
  hold.acknowledgedAt = Date.now();
  ctx.save();
}

function saveResult(ctx, action, { count = 1, source } = {}) {
  const { record } = ctx;
  if (!Object.hasOwn(labels, action) || !Number.isSafeInteger(count) || count < 1) return ctx.save();
  const now = Date.now();
  const at = source ? source.acknowledgedAt : now;
  const { day } = require('./pet-travel-access');
  if (!Number.isSafeInteger(at) || at < 1 || at > now || day(at) !== day(now)) return ctx.save();
  const receipt = { id: randomUUID(), at, action };
  const pending = Array.isArray(record.pendingEvents) ? record.pendingEvents : [];
  record.pendingEvents = [...pending, receipt].slice(-require('./daily-events').MAX_EVENTS);
  ctx.save();
  try {
    require('./automation-observability').logActivityAction(action, count, receipt);
  } catch { /* A journalled receipt survives a failed local log. */ }
}

// A receipt can survive a crash after the append. Once it has aged out of
// the retained window, absence from the visible IDs cannot prove a lost write.
function restoreEvents(ctx) {
  const { record } = ctx;
  if (!record.pendingEvents) return;
  const pending = Array.isArray(record.pendingEvents) ? record.pendingEvents : [];
  const daily = require('./daily-events');
  const { day } = require('./pet-travel-access');
  const { restoreActivityEvent } = require('./automation-observability');
  const today = daily.todayKey();
  const visible = daily.readPersistedTodayEvents(process.env.FARM_ACCOUNT_ID || '');
  const seen = new Set(visible.map(row => row.id));
  const cutoff = visible.length >= daily.MAX_EVENTS ? visible[0].at : 0;
  const remaining = pending.slice(-daily.MAX_EVENTS).filter(receipt => {
    if (!daily.validActionReceipt(receipt) || typeof receipt.action !== 'string' || !Object.hasOwn(labels, receipt.action)) return false;
    if (day(receipt.at) !== today || receipt.at > Date.now() || receipt.at <= cutoff || seen.has(receipt.id)) return false;
    try { return !restoreActivityEvent(receipt); } catch { return true; }
  });
  if (remaining.length && remaining.length === pending.length) return;
  if (remaining.length) record.pendingEvents = remaining;
  else delete record.pendingEvents;
  try { ctx.save(); } catch { /* The old journal can safely retry the same IDs. */ }
}

// Status only. The journal remains the sole producer of confirmed rewards.
function logPartyStatus(source, message) {
  if (source !== 'manual' && source !== 'auto') return;
  try {
    require('../utils/utils').log('活动', `宠物同游 · ${source === 'auto' ? '自动' : '手动'} · ${message}`, {
      module: 'activity', event: 'travel_party_status', logKind: 'status',
    });
  } catch { /* Display failures must not change operation outcomes. */ }
}

module.exports = { labels, logPartyStatus, rememberReply, saveResult, restoreEvents };
