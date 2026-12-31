// A visible List entry identifies the client screen, not access to personal content.
const activityIds = {
  ANNUAL_REPORT_GROUP_ACTIVITY_ID: 2027010100,
  ANNUAL_REPORT_ACTIVITY_ID: 2027010101,
};
const { ANNUAL_REPORT_GROUP_ACTIVITY_ID: root, ANNUAL_REPORT_ACTIVITY_ID: child } = activityIds;
const start = Date.parse('2026-12-31T10:00:00+08:00');
const end = Date.parse('2027-01-08T00:00:00+08:00');

function annualReportOpen(now = Date.now()) {
  return now >= start && now < end;
}

function entryOf(list) {
  const roots = list.filter(row => row.id === root);
  const children = list.filter(row => row.id === child);
  if (!roots.length && !children.length) return 'absent';
  const matches = (row, parentId, type) => row.parentId === parentId && row.type === type
    && row.title === '年度报告' && row.startTime === start / 1000 && row.endTime === end / 1000 - 1
    && typeof row.visible === 'boolean';
  if (roots.length !== 1 || children.length !== 1 || !matches(roots[0], 0, 1)
    || !matches(children[0], root, 37) || children[0].payload?.uid !== 'AnnualReportStartUI') return 'incomplete';
  return roots[0].visible && children[0].visible ? 'listed' : 'hidden';
}

async function readAnnualReport(provider, accountId) {
  if (!annualReportOpen()) return { active: false };
  const list = await provider.getActivityDiscoveryList(accountId);
  const readAt = Date.now();
  if (!annualReportOpen(readAt)) return { active: false };
  if (!Array.isArray(list) || list.some(row => !Number.isSafeInteger(row?.id) || row.id <= 0))
    throw new Error('活动列表格式异常');
  return { active: true, readAt, entry: entryOf(list) };
}

module.exports = { activityIds, annualReportOpen, readAnnualReport };
