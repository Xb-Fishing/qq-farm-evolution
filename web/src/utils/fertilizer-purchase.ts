interface PurchaseDraft {
  automation: { fertilizer_buy_organic?: boolean, fertilizer_buy_normal?: boolean }
  fertilizerBuyOrganicCount: number
  fertilizerBuyOrganicThresholdHours: number
  fertilizerBuyNormalCount: number
  fertilizerBuyNormalThresholdHours: number
  fertilizerBuyCheckIntervalMinutes: number
}

export function fertilizerPurchaseIssue(settings: PurchaseDraft) {
  const { fertilizer_buy_organic: organic, fertilizer_buy_normal: normal } = settings.automation
  const fields = [
    [organic, 'fertilizerBuyOrganicCount', '有机化肥购买数量', 999],
    [organic, 'fertilizerBuyOrganicThresholdHours', '有机化肥触发阈值（小时）', 720],
    [normal, 'fertilizerBuyNormalCount', '无机化肥购买数量', 999],
    [normal, 'fertilizerBuyNormalThresholdHours', '无机化肥触发阈值（小时）', 720],
    [organic || normal, 'fertilizerBuyCheckIntervalMinutes', '购肥检测间隔（分钟）', 1440],
  ] as const
  for (const [enabled, field, label, max] of fields) {
    if (!enabled)
      continue
    const value = settings[field]
    if (!Number.isInteger(value) || value < 1 || value > max)
      return { field, message: `${label}请填 1 到 ${max} 的整数` }
  }
  return null
}
