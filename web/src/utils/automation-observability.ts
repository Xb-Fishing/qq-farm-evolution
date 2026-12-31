export const AUTOMATION_CATEGORY_LABELS: Record<string, string> = {
  farm: '农场',
  task: '任务',
  rewards: '日常奖励',
  warehouse: '出售',
  fertilizer: '化肥',
  land: '土地',
  shop: '商城',
  friend: '好友互动',
  activity: '活动',
  ranch: '牧场',
  restaurant: '餐厅',
  login: '登录维护',
  system: '系统',
}

export const RANCH_LOG_EVENT_LABELS: Record<string, string> = {
  ranch_automation_action: '操作回执',
  ranch_automation_status: '巡查状态',
  ranch_feed_reconciliation: '供草核验',
  ranch_schedule: '调度',
  ranch_roster_scan: '名单核对',
  ranch_mall_gift_claimed: '礼包领取',
  ranch_mall_gift_reconciled: '礼包核验',
}

export const AUTOMATION_LOG_EVENT_GROUPS = [
  { label: '自动控制：查询/检查', value: 'automation_query,扫描任务,扫描活跃奖励,milk_tea_refresh,milk_tea_auto_check' },
  { label: '自动控制：配置变化', value: 'automation_config' },
  { label: '自动控制：任务/奖励', value: '任务领奖中,任务领奖异常,领取任务,领取活跃奖励,图鉴奖励,email_rewards,daily_share,month_card_gift,mall_free_gifts,vip_daily_gift' },
  { label: '自动控制：化肥', value: '购买化肥,开启化肥礼包,施肥,常规施肥,多季节施肥' },
  { label: '自动控制：土地', value: '解锁土地,升级土地' },
  { label: '自动控制：出售', value: 'sell_success,sell_done,sell_failed,sell_empty' },
  { label: '自动控制：商城', value: '神秘商人自动购买,mall_free_gifts' },
  { label: '自动控制：好友互动', value: '帮助好友,照顾好友,在线自动捣乱,放置黄金虫,自动同意好友' },
  { label: '自动控制：牧场', value: Object.keys(RANCH_LOG_EVENT_LABELS).join(',') },
  { label: '餐厅托管', value: '餐厅托管' },
  { label: '餐厅手动操作', value: '餐厅操作' },
  { label: '餐厅核对', value: '餐厅核对' },
  { label: '活动操作', value: 'activity_confirmed,muge_reward_claimed,muge_task_advanced' },
  { label: '自动控制：奶茶', value: 'milk_tea_operate,milk_tea_auto_check' },
]

export function getDailyEventCategory(event: { type: string, category?: string }) {
  if (event.category && Object.keys(AUTOMATION_CATEGORY_LABELS).includes(event.category))
    return event.category
  if (['harvest', 'plant', 'farming', 'harvest_failed', 'plant_failed', 'farming_failed'].includes(event.type))
    return 'farm'
  if (['steal', 'friend_online'].includes(event.type))
    return 'friend'
  if (['kickout', 'reconnect_failed', 'code_refresh_failed', 'credential_keepalive_failed'].includes(event.type))
    return 'login'
  return 'system'
}

export function matchesRuntimeLogFilter(
  entry: { tag?: string, msg?: string, meta?: Record<string, unknown>, isWarn?: boolean },
  filter: { module: string, event: string, keyword: string, isWarn: string },
) {
  const meta = entry.meta || {}
  const system = entry.tag === '系统' || entry.tag === '错误'
  if (filter.module && meta.module !== filter.module && !(filter.module === 'system' && system))
    return false
  if (filter.event && !filter.event.split(',').includes(String(meta.event || '')))
    return false
  if (filter.isWarn && Boolean(entry.isWarn) !== (filter.isWarn === 'warn'))
    return false
  const words = filter.keyword.toLowerCase().trim().split(/\s+/).filter(Boolean)
  if (!words.length)
    return true
  const text = [entry.tag, entry.msg, JSON.stringify(meta)].join(' ').toLowerCase()
  return words.every(word => text.includes(word))
}
