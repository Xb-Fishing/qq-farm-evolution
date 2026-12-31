const snow = require('./snowy-wish-summary');

// List 有时仍列出刚结束的活动，且子节点可能先于根节点出现。
function activitySeconds(value) {
  const time = Number(value);
  if (!Number.isFinite(time) || time <= 0) return 0;
  return time > 1e12 ? Math.floor(time / 1000) : time;
}

// 只读复查与雪乡面板共用截止时间，保留 List 标记的最后一秒。
function activityReviewEndSeconds(item) {
  const end = activitySeconds(item?.endTime);
  const id = Number(item?.id);
  const until = (end + 1) * 1000;
  if (until === snow.mainEndsAt && (id === snow.SNOWY_WISH_DROP_ID || id === snow.SNOWY_WISH_SHARE_ID)) return end + 1;
  if (until === snow.exchangeEndsAt && id !== snow.SNOWY_WISH_DROP_ID && snow.SNOWY_WISH_ACTIVITY_IDS.includes(id)) return end + 1;
  return end;
}

function activityEnded(item, nowSeconds = Math.floor(Date.now() / 1000)) {
  const end = activityReviewEndSeconds(item);
  return end > 0 && end <= nowSeconds;
}

function indexActivityWindows(activities, nowSeconds = Math.floor(Date.now() / 1000)) {
  const byId = new Map();
  for (const item of activities || []) {
    const id = Number(item?.id);
    if (!Number.isSafeInteger(id) || id <= 0) continue;
    // 同一 ID 上下期交叠，旧的结束记录不能覆盖新一期。
    if (!byId.has(id) || (activityEnded(byId.get(id), nowSeconds) && !activityEnded(item, nowSeconds)))
      byId.set(id, item);
  }
  return byId;
}

function branchEnded(item, byId, nowSeconds) {
  const seen = new Set();
  let current = item;
  while (current && !seen.has(current)) {
    if (activitySeconds(current.endTime)) return activityEnded(current, nowSeconds);
    if (activitySeconds(current.startTime) > nowSeconds) return false;
    seen.add(current);
    current = byId.get(Number(current.parentId));
  }
  return false;
}

module.exports = { activityEnded, activitySeconds, activityReviewEndSeconds, branchEnded, indexActivityWindows };
