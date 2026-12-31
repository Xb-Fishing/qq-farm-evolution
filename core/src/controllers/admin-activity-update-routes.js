const { activityEnded, activitySeconds, branchEnded, indexActivityWindows } = require('../services/activity-window');
const { validClientVersion } = require('../runtime/client-runtime-version');
const { getGameRequestDeferral } = require('../utils/game-request-deferral');
const activity = require('../services/activity');
const { SNOWY_WISH_ACTIVITY_IDS } = require('../services/snowy-wish-summary');
const {
  getActivityUpdateState,
  MANUAL_SCAN_UPSTREAM_CACHE_MS,
  runActivityUpdateScan,
  startActivityUpdateMonitor,
} = require('../services/activity-update-monitor');

function selectUnknownOnlineActivities(activities, knownIds, nowSeconds = Math.floor(Date.now() / 1000)) {
  const known = new Set((knownIds || []).map(Number));
  const byId = indexActivityWindows(activities, nowSeconds);
  return [...byId.values()].filter(item =>
    !known.has(Number(item.id)) && !branchEnded(item, byId, nowSeconds));
}

function selectActivitySnapshotRoots(activities, candidates) {
  const byId = indexActivityWindows(activities);
  const roots = new Map();
  for (const candidate of candidates || []) {
    let current = candidate;
    const seen = new Set();
    while (Number(current?.parentId) > 0 && !seen.has(Number(current?.id))) {
      seen.add(Number(current?.id));
      const parent = byId.get(Number(current.parentId));
      if (!parent) break;
      current = parent;
    }
    const rootId = Number(current?.id);
    if (rootId > 0 && !Number(current.parentId) && !roots.has(rootId)) roots.set(rootId, current);
  }
  return [...roots.values()].slice(0, 20);
}

function selectKnownActivityReviewRoots(activities, knownIds, nowSeconds = Math.floor(Date.now() / 1000)) {
  const known = new Set((knownIds || []).map(Number));
  return (activities || [])
    .filter((item) => {
      const id = Number(item?.id);
      const parentId = Number(item?.parentId) || 0;
      const startTime = activitySeconds(item?.startTime);
      return id > 0
        && known.has(id)
        && parentId === 0
        && item?.visible !== false
        && (!startTime || startTime <= nowSeconds)
        && !activityEnded(item, nowSeconds);
    })
    // List 已能识别年度报告入口，优先为其他活动保留详情名额。
    .sort((a, b) => Number(a.id === activity.ANNUAL_REPORT_GROUP_ACTIVITY_ID) - Number(b.id === activity.ANNUAL_REPORT_GROUP_ACTIVITY_ID)
      || Number(b?.enabled) - Number(a?.enabled) || activitySeconds(b?.endTime) - activitySeconds(a?.endTime))
    .slice(0, 4);
}

function anonymizeAnnouncementFacts(value) {
  if (!Array.isArray(value.entries)) return {};
  const entries = value.entries.slice(0, 30).flatMap(entry => {
    if (typeof entry?.id !== 'string' || !/^[1-9]\d{0,18}$/.test(entry.id)
        || !/^[a-f0-9]{64}$/.test(entry.titleHash)) return [];
    return [{
      id: entry.id,
      titleHash: entry.titleHash,
      contentHash: /^[a-f0-9]{64}$/.test(entry.contentHash) ? entry.contentHash : '',
      detailLoaded: entry.detailLoaded === true,
      textAvailable: entry.textAvailable === true,
      ...(/^announcement-[a-f0-9]{64}\.json$/.test(entry.historyRef) ? { historyRef: entry.historyRef } : {}),
      ...(entry.historyUnavailable === true ? { historyUnavailable: true } : {}),
    }];
  });
  const listComplete = value.listComplete === true && entries.length === value.entries.length;
  if (!listComplete && !entries.length) return { listComplete: false, factsHash: '' };
  return { entries, listComplete };
}

// 证据概要脱敏：只保留各入口状态/数量/时间/语义哈希与缺证项；
// 不透出公告标题正文、邮件 ID 明细或任何账号身份。
function anonymizeGameUpdateEvidence(evidence) {
  if (!evidence || typeof evidence !== 'object') return { status: 'unknown', error: '证据回包为空' };
  const sources = {};
  for (const [name, value] of Object.entries(evidence.sources || {})) {
    sources[name] = value?.status === 'ok' || value?.status === 'partial'
      ? { status: value.status, fetchedAt: value.fetchedAt,
        factsHash: /^[a-f0-9]{64}$/.test(value.factsHash) ? value.factsHash : '',
        ...(name === 'clientVersion' ? { latestVersion: validClientVersion(value.latestVersion) ? value.latestVersion : '', configuredVersion: validClientVersion(value.configuredVersion) ? value.configuredVersion : '', currentVersion: validClientVersion(value.currentVersion) ? value.currentVersion : '', synchronized: value.synchronized === true && validClientVersion(value.currentVersion) && validClientVersion(value.configuredVersion), outdated: value.outdated === true } : {}),
        ...(name === 'announcements' ? anonymizeAnnouncementFacts(value) : {}),
        ...(name === 'emails' ? { boxes: Object.fromEntries([1, 2].map(box => [box, {
          status: value.boxes?.[box]?.status || 'unknown',
          factsHash: /^[a-f0-9]{64}$/.test(value.boxes?.[box]?.factsHash) ? value.boxes[box].factsHash : '',
        }])) } : {}) }
      : { status: 'unknown', errorClass: value?.errorClass || '' };
  }
  const emptyPartialAnnouncement = Array.isArray(evidence.sources?.announcements?.entries)
    && !Array.isArray(sources.announcements?.entries);
  return {
    status: String(evidence.status || 'unknown'),
    collectedAt: Number(evidence.collectedAt) || 0,
    semanticHash: /^[a-f0-9]{64}$/.test(evidence.semanticHash) ? evidence.semanticHash : '',
    factsComplete: evidence.factsComplete === true && !emptyPartialAnnouncement,
    sources,
    gaps: Array.isArray(evidence.gaps) ? evidence.gaps.map(gap => String(gap?.entry || '')).filter(Boolean) : [],
  };
}

function registerAdminActivityUpdateRoutes({ app, provider, requireAdminToken }) {
  const knownActivityIds = Object.entries(activity)
    .filter(([key, value]) => key.endsWith('_ACTIVITY_ID') && Number.isFinite(Number(value)))
    .map(([, value]) => Number(value))
    .concat(SNOWY_WISH_ACTIVITY_IDS);
  const scanOnlineActivities = async (knownIds) => {
    const accounts = provider.getAccounts()?.accounts || [];
    const account = accounts.find((item) => {
      if (!item.running || !provider.isAccountRunning(item.id)) return false;
      const status = provider.getStatus(item.id);
      return !!status?.connection?.connected;
    });
    if (!account) {
      return {
        available: false,
        error: '没有已连接账号，暂时无法调用 ActivityService.List',
        activities: [],
        groups: [],
        unknownActivityIds: [],
      };
    }

    // 既有扫描流程先做一次有界更新证据采集（公告/双箱邮件/节日/任务/图鉴/商城
    // 各一次，Worker 侧 60s 缓存共享）。失败/缺接口返回显式 unknown 概要，
    // 不吞错、不冒充空态，也不让证据失败中断整轮活动扫描。
    let collectedGameUpdateEvidence = null;
    let gameUpdateEvidence = { status: 'unknown', error: '证据采集入口不可用' };
    if (typeof provider.getGameUpdateEvidence === 'function') {
      try {
        collectedGameUpdateEvidence = await provider.getGameUpdateEvidence(account.id, {});
        gameUpdateEvidence = anonymizeGameUpdateEvidence(collectedGameUpdateEvidence);
      } catch {
        collectedGameUpdateEvidence = null;
        gameUpdateEvidence = { status: 'unknown', errorClass: 'read_failed' };
      }
    }

    const solar = collectedGameUpdateEvidence?.sources?.solarCalendar;
    let festivalCalendar = collectedGameUpdateEvidence
      ? { available: false, error: '节日签到读取未完成' }
      : null;
    if (solar?.status === 'ok' && Array.isArray(solar.state?.events) && Array.isArray(solar.state?.seasons)) {
      festivalCalendar = { ...solar.state, available: true };
    }

    let activities;
    try {
      activities = await provider.getActivityDiscoveryList(account.id);
      if (!Array.isArray(activities)) throw new Error('活动列表回包无效');
    } catch (error) {
      const deferral = getGameRequestDeferral(error);
      return {
        available: false,
        error: deferral?.message || '活动列表读取失败',
        ...(deferral ? { code: deferral.code } : {}),
        activities: [],
        groups: [],
        unknownActivityIds: [],
        festivalCalendar: festivalCalendar || { available: false, error: '节日签到读取未完成' },
        gameUpdateEvidence,
      };
    }
    // 活动 ID 是内容批次标识，不保证按开放日期单调递增。例如服务端可能在 8 月
    // 才开放 7 月批次 ID；在线 List 已经是权威发现源，不能再用历史最大 ID 过滤。
    const unknown = selectUnknownOnlineActivities(activities, knownIds);
    const groups = [];
    const requestedRoots = new Set();
    async function readGroup(item, reviewKind) {
      const id = Number(item.id);
      if (requestedRoots.has(id) || activityEnded(item)) return;
      requestedRoots.add(id);
      try {
        const snapshot = await provider.getActivityGroupSnapshot(account.id, item.id, '');
        if (Number(snapshot?.id) !== id) throw new Error('活动详情与列表不匹配');
        groups.push({ ...snapshot, reviewKind });
      } catch (error) {
        groups.push({ id: item.id, title: item.title, reviewKind, error: error.message || String(error) });
      }
    }
    // 只读取 List 已明确下发的活动根节点。子节点随根 GetGroup 一次返回，禁止按
    // 日期枚举未发布 ID，也禁止逐个对子节点做试探请求，避免命中风控诱导接口。
    for (const item of selectActivitySnapshotRoots(activities, unknown)) await readGroup(item, 'candidate');
    // 每 30 分钟的既有活动扫描顺带复核最多 4 个当前活动根节点。这样活动 ID
    // 已登记后，活动说明、玩法和 UI 完整性仍有证据可供每日 Agent 检查；不会对
    // 每个子节点逐个请求，也不会改变任何活动状态。
    const reviewRoots = selectKnownActivityReviewRoots(activities, knownIds);
    for (const item of reviewRoots) await readGroup(item, 'known-active');
    const annual = activities.find(item => item?.id === activity.ANNUAL_REPORT_GROUP_ACTIVITY_ID && item.parentId === 0);
    if (annual?.visible && !requestedRoots.has(annual.id) && !activityEnded(annual)
      && activitySeconds(annual.startTime) <= Date.now() / 1000) {
      // 即使没有额外 GetGroup 名额，本次 List 的入口和规则变化也必须可见。
      groups.push({ ...annual, reviewKind: 'list-only', children: activities.filter(item => item?.parentId === annual.id) });
    }
    // 每轮既有低频活动扫描只补一次 Bag，报告保留匿名识别缺口。
    // Worker 内同一份 Bag 同时生成详情和种子列表，避免跨回包数量漂移。
    let seedRecognition = { available: false, issues: [] };
    try {
      const bag = await provider.getBag(account.id);
      if (bag?.seedRecognition) seedRecognition = bag.seedRecognition;
    } catch { /* 无库存证据不等于没有识别缺口。 */ }
    if (!collectedGameUpdateEvidence && typeof provider.getSolarCalendar === 'function') {
      try { festivalCalendar = { available: true, ...await provider.getSolarCalendar(account.id) }; }
      catch { festivalCalendar = { available: false, error: '节日签到读取失败，不能据此认定没有活动' }; }
    }
    return {
      available: true,
      seedRecognition,
      festivalCalendar,
      gameUpdateEvidence,
      accountName: account.name || account.nick || '在线账号',
      scannedAt: Date.now(),
      activities,
      groups,
      checkedActivityIds: reviewRoots.map(item => Number(item.id)),
      probes: {
        attempted: 0,
        candidates: 0,
        matched: 0,
        activityGroups: 0,
        disabledReason: '禁止枚举未由 ActivityService.List 下发的活动 ID',
      },
      unknownActivityIds: unknown.map(item => Number(item.id)),
    };
  };
  startActivityUpdateMonitor({
    knownActivityIds,
    onlineScanner: scanOnlineActivities,
    localScanEnabled: String(process.env.ACTIVITY_LOCAL_SCAN_ENABLED || '').toLowerCase() === 'true',
  });

  app.get('/api/activity/update/status', requireAdminToken, (req, res) => {
    res.json({
      ok: true,
      ...getActivityUpdateState(),
      upstreamCacheMs: MANUAL_SCAN_UPSTREAM_CACHE_MS,
    });
  });

  app.post('/api/activity/update/scan', requireAdminToken, async (req, res) => {
    try {
      const previousScannedAt = Number(getActivityUpdateState().report?.scannedAt) || 0;
      const report = await runActivityUpdateScan({ maxAgeMs: MANUAL_SCAN_UPSTREAM_CACHE_MS });
      res.json({
        ok: true,
        report,
        ...getActivityUpdateState(),
        upstreamCached: previousScannedAt > 0 && Number(report?.scannedAt) === previousScannedAt,
        upstreamCacheMs: MANUAL_SCAN_UPSTREAM_CACHE_MS,
      });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message || '活动更新扫描失败' });
    }
  });

}

module.exports = {
  registerAdminActivityUpdateRoutes,
  selectKnownActivityReviewRoots,
  selectActivitySnapshotRoots,
  selectUnknownOnlineActivities,
};
