<script setup lang="ts">
import { useIntervalFn } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import api from '@/api'
import AccountDialog from '@/components/AccountDialog'
import CheckCountdowns from '@/components/CheckCountdowns.vue'
import DailyEarnings from '@/components/DailyEarnings.vue'
import FarmHeader from '@/components/overview/FarmHeader.vue'
import RequestProfile from '@/components/overview/RequestProfile.vue'
import ResourceBalances from '@/components/overview/ResourceBalances.vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseInput from '@/components/ui/BaseInput.vue'
import BaseSelect from '@/components/ui/BaseSelect.vue'
import { useAccountStore } from '@/stores/account'
import { useBagStore } from '@/stores/bag'
import { useStatusStore } from '@/stores/status'
import { useToastStore } from '@/stores/toast'
import { recoveryLabel } from '@/utils/accountRecovery'
import { AUTOMATION_CATEGORY_LABELS, AUTOMATION_LOG_EVENT_GROUPS, getDailyEventCategory, matchesRuntimeLogFilter, RANCH_LOG_EVENT_LABELS } from '@/utils/automation-observability'
import { formatDuration } from '@/utils/duration'

const ProgramUpdateNotice = defineAsyncComponent(() => import('@/components/overview/ProgramUpdateNotice.vue'))
const statusStore = useStatusStore()
const accountStore = useAccountStore()
const bagStore = useBagStore()
const toastStore = useToastStore()

const {
  status: rawStatus,
  logs: statusLogs,
  accountLogs: statusAccountLogs,
  realtimeConnected,
  currentStatusReady,
} = storeToRefs(statusStore)
const status = computed(() => currentStatusReady.value ? rawStatus.value : null)
const { currentAccountId, currentAccount } = storeToRefs(accountStore)
const reloginBusy = ref(false)
const showReloginModal = ref(false)

// UI 操作代次：新扫码取代进行中的直接重登反馈（账号锁/后台代次各自独立处理）
let loginFlowSeq = 0

async function reloginFromHome() {
  const account = accountStore.currentAccount
  if (!account || reloginBusy.value)
    return
  reloginBusy.value = true
  const flow = loginFlowSeq
  const requestedAccountId = account.id
  try {
    // 优先恢复现有连接，只有后端明确需要扫码时才打开扫码页。
    // await 期间用户可能已切换账号或已主动重新扫码：迟到结果既不能给
    // 别的账号弹扫码、不能误提示旧成功，也不能重新弹已被扫码取代的 QR。
    const result = await accountStore.reloginAccount(account.id)
    const superseded = loginFlowSeq !== flow
      || accountStore.currentAccount?.id !== requestedAccountId
    if (superseded)
      return
    if (result.ok) {
      toastStore.success(result.mode === 'existing_connection' ? '已恢复现有连接（未重新登录游戏）' : '已提交登录')
      void Promise.allSettled([statusStore.fetchStatus(requestedAccountId), accountStore.fetchAccounts()])
      return
    }
    if (result.needScan === true)
      showReloginModal.value = true
    else
      toastStore.error(result.error || '连接恢复尚未完成，请稍后重试')
  }
  catch (error: any) {
    if (loginFlowSeq === flow && accountStore.currentAccount?.id === requestedAccountId) {
      if (error?.response?.data?.needScan === true)
        showReloginModal.value = true
      else
        toastStore.error(error?.response?.data?.error || '暂时无法恢复连接，请稍后重试')
    }
  }
  finally {
    if (loginFlowSeq === flow)
      reloginBusy.value = false
  }
}

// 显式重新扫码授权：不尝试旧凭据，直接为当前账号打开微信扫码（在线也可用）。
// 取代进行中的直接重登：其迟到成功/失败都被忽略，旧 finally 不再动 busy。
function rescanFromHome() {
  const account = accountStore.currentAccount
  if (!account || account.platform !== 'wx')
    return
  loginFlowSeq += 1
  reloginBusy.value = false
  showReloginModal.value = true
}

// 凭据已被系统判定失效的微信账号：跳转自助重扫页（可把二维码推送到手机）。
const currentAccountNeedsRescan = computed(() =>
  !!(currentAccount.value as (typeof currentAccount.value & { needsWxRescan?: boolean }) | null)?.needsWxRescan)

function openWxLoginHelp() {
  const account = accountStore.currentAccount
  if (!account || account.platform !== 'wx')
    return
  window.location.href = `/wx-login-help?accountId=${encodeURIComponent(String(account.id))}`
}

// 扫码保存成功：刷新账号列表；仅当保存的就是当前账号时清它的旧状态
// 显示缓存并等待新状态（打开 QR 或保存失败都不清，保留旧正常显示）
async function onAccountSaved(savedAccountId?: string) {
  showReloginModal.value = false
  const savedId = savedAccountId == null ? '' : String(savedAccountId)
  const isCurrentAccountSaved = !!savedId && savedId === String(accountStore.currentAccount?.id ?? '')
  // 先清当前账号旧状态再刷新列表：授权已保存落盘，列表刷新失败也不得把
  // 已保存当失败回滚显示（不重开 QR、不清别的账号）
  if (isCurrentAccountSaved) {
    statusStore.clearAccountScopedData()
    bagStore.clearBag()
    resetDashboardState()
  }
  try {
    await accountStore.fetchAccounts()
  }
  catch { /* 账号列表刷新失败有界处理：缓存已清，等 realtime / 下次轮询补齐 */ }
  if (isCurrentAccountSaved && savedId === String(currentAccountId.value))
    await Promise.allSettled([statusStore.fetchStatus(savedId), refresh()])
}
const { dashboardItems } = storeToRefs(bagStore)

const logContainer = ref<HTMLElement | null>(null)
const autoScroll = ref(true)
const lastBagFetchAt = ref(0)
const clearingLogs = ref(false)

const filter = reactive({
  module: '',
  event: '',
  keyword: '',
  isWarn: '',
})

const hasActiveLogFilter = computed(() =>
  !!(filter.module || filter.event || filter.keyword || filter.isWarn),
)
const currentAccountDisconnected = computed(() =>
  currentStatusReady.value && !status.value?.connection?.connected,
)

const accountLogRows = computed(() => (statusAccountLogs.value || []).map((log: any) => ({
  ts: new Date(log.time).getTime(),
  time: log.time,
  tag: log.action === 'Error' ? '错误' : '系统',
  msg: log.reason ? `${log.msg} (${log.reason})` : log.msg,
  isAccountLog: true,
  isWarn: log.action === 'Error',
})))

// 同一秒可能有内容完全相同的多笔操作，插入新行时仍复用已有节点。
const logKeys = new WeakMap<object, number>()
let logSequence = 0
function logRowKey(row: object) {
  if (!logKeys.has(row))
    logKeys.set(row, ++logSequence)
  return logKeys.get(row)
}

const allLogs = computed(() => {
  const rows = [...(statusLogs.value || []), ...accountLogRows.value]
  return (hasActiveLogFilter.value ? rows.filter(row => matchesRuntimeLogFilter(row, filter)) : rows)
    .sort((a: any, b: any) => b.ts - a.ts)
})

const modules = [
  { label: '全部模块', value: '' },
  { label: '农场', value: 'farm' },
  { label: '好友', value: 'friend' },
  { label: '仓库', value: 'warehouse' },
  { label: '任务', value: 'task' },
  { label: '活动', value: 'activity' },
  { label: '牧场', value: 'ranch' },
  { label: '餐厅', value: 'restaurant' },
  { label: '系统', value: 'system' },
]

// value 必须与后端日志 meta.event 一致；同一动作在不同代码路径有中英文两种事件名，
// 用逗号合并（后端按逗号拆分做 OR 匹配）
const events = [
  { label: '全部事件', value: '' },
  ...AUTOMATION_LOG_EVENT_GROUPS,
  { label: '偷好友菜', value: '偷好友菜' },
  { label: '化肥趋势触发', value: '化肥趋势触发' },
  { label: '化肥盯梢冷却', value: '化肥盯梢冷却' },
  { label: '重点预布控', value: '重点预布控' },
  { label: '重点监控生效', value: '重点监控' },
  { label: '重点低频观察', value: '重点低频观察窗口,重点盯梢窗口' },
  { label: '照顾好友', value: '照顾好友' },
  { label: '帮助好友', value: '帮助好友' },
  { label: '进入农场', value: '进入农场' },
  { label: '好友巡查', value: '好友巡查循环' },
  { label: '偷菜巡查', value: '偷菜巡查' },
  { label: '一键务农', value: '一键务农' },
  { label: '农场巡查', value: '农场循环' },
  { label: '土地提醒', value: '土地推送通知' },
  { label: '收获作物', value: '收获作物,到点保护收获' },
  { label: '清理枯枝', value: '铲除植物' },
  { label: '种植种子', value: '种植种子' },
  { label: '选择种子', value: '选择种子' },
  { label: '施加化肥', value: '施肥,fertilize' },
  { label: '催熟', value: '催熟' },
  { label: '购买种子', value: '购买种子' },
  { label: '购买化肥', value: '购买化肥,fertilizer_buy' },
  { label: '金豆豆藏品礼包', value: 'gold_bean_gift_open' },
  { label: '开启礼盒', value: '开启化肥礼包,fertilizer_gift_open' },
  { label: '升级土地', value: '升级土地' },
  { label: '解锁土地', value: '解锁土地' },
  { label: '获取任务', value: '扫描任务' },
  { label: '完成任务', value: '领取任务,task_claim' },
  { label: '免费礼包', value: 'mall_free_gifts' },
  { label: '分享奖励', value: 'daily_share' },
  { label: '会员礼包', value: 'vip_daily_gift' },
  { label: '月卡礼包', value: 'month_card_gift' },
  { label: '邮箱领取', value: 'email_rewards' },
  { label: '图鉴奖励', value: '图鉴奖励' },
  { label: '同气礼包', value: '同气连枝礼包,dog_skill_gift_claim' },
  { label: '收获后出售', value: '收获后出售' },
  { label: '偷菜后出售', value: '偷菜后出售' },
  { label: '出售成功', value: 'sell_success,sell_done' },
]

const logLevels = [
  { label: '全部级别', value: '' },
  { label: '普通', value: 'info' },
  { label: '警告', value: 'warn' },
]

const eventLabelMap: Record<string, string> = Object.fromEntries(
  events
    .filter(event => event.value)
    .flatMap(event => event.value.split(',').map(v => [v.trim(), event.label])),
)

const displayName = computed(() => {
  const account = currentAccount.value
  const label = account?.name?.trim()
  const name = String(status.value?.status?.name || account?.nick || '').trim()
  if (label && name && name !== label)
    return `${name} (${label})`
  return name || label || (account ? '未命名' : '尚未选择账号')
})
const connected = computed(() => {
  const account = currentAccount.value
  if (!account || account.recovery || account.autoLogin === false || account.running === false)
    return false
  return status.value?.connection ? status.value.connection.connected === true : account.connected === true
})
const recoveryText = computed(() => !connected.value ? recoveryLabel(currentAccount.value) : '')
const accountState = computed(() => {
  if (!currentAccount.value)
    return currentAccountId.value || accountStore.loading ? '加载账号中' : '暂无账号'
  if (connected.value)
    return '在线'
  if (currentAccountNeedsRescan.value)
    return '需要重新扫码'
  if (currentAccount.value.autoLogin === false && !currentAccount.value.running)
    return '已手动停用'
  if (recoveryText.value)
    return currentAccount.value.recovery?.state === 'retrying' ? '重连中' : '等待重连'
  if (currentAccount.value.running === false)
    return '已停止'
  return currentStatusReady.value ? '离线' : '检查中'
})

const expRate = computed(() => {
  const gain = status.value?.sessionExpGained || 0
  const uptime = status.value?.uptime || 0
  if (!uptime)
    return '0/小时'
  const rate = gain / (uptime / 3600)
  return `${Math.floor(rate)}/小时`
})

const timeToLevel = computed(() => {
  const gain = status.value?.sessionExpGained || 0
  const uptime = status.value?.uptime || 0
  const current = status.value?.levelProgress?.current || 0
  const needed = status.value?.levelProgress?.needed || 0

  if (!needed || !uptime || gain <= 0)
    return ''

  const ratePerHour = gain / (uptime / 3600)
  if (ratePerHour <= 0)
    return ''

  const expNeeded = Math.max(0, needed - current)
  const minsToLevel = expNeeded / (ratePerHour / 60)

  if (minsToLevel < 60)
    return `约 ${Math.ceil(minsToLevel)} 分钟后升级`
  return `约 ${(minsToLevel / 60).toFixed(1)} 小时后升级`
})

const localUptime = ref(0)
const slowdownActive = ref(false)
const slowdownRemainSec = ref(0)
const slowdownDelaySec = ref(0)
const slowdownClearing = ref(false)

interface WatchlistRipe {
  gid: number
  name: string
  ripeAt: number
  remainSec: number
  inWindow: boolean
  matured?: boolean
}
const watchlistRipe = ref<WatchlistRipe[]>([])
const watchlistWindowMinutes = ref(1)
const lastRipeAtByGid = new Map<number, number>()

// 快照与计时器隔离。只对本轮仍在名单内的目标保留更早的有效成熟时间。
function updateWatchlist(rows: WatchlistRipe[]) {
  const now = Date.now()
  const current = new Set(rows.map(row => row.gid))
  for (const gid of lastRipeAtByGid.keys()) {
    if (!current.has(gid))
      lastRipeAtByGid.delete(gid)
  }
  watchlistRipe.value = rows.map((row) => {
    const previous = lastRipeAtByGid.get(row.gid) || 0
    const ripeAt = !row.matured && previous > now && row.ripeAt > previous ? previous : row.ripeAt
    lastRipeAtByGid.set(row.gid, ripeAt)
    return { ...row, ripeAt }
  })
  tickWatchlist(now)
}

function tickWatchlist(now: number) {
  for (const row of watchlistRipe.value) {
    row.remainSec = Math.max(0, Math.ceil((row.ripeAt - now) / 1000))
    row.inWindow = row.remainSec <= watchlistWindowMinutes.value * 60
    row.matured = row.remainSec <= 0
  }
}

async function clearSlowdown() {
  if (!currentAccountId.value || slowdownClearing.value)
    return
  slowdownClearing.value = true
  try {
    const { data } = await api.post('/api/breaker/clear', {}, {
      headers: { 'x-account-id': currentAccountId.value },
    })
    if (data?.ok) {
      if (data.data?.cleared) {
        toastStore.success('异常降速已取消，恢复正常巡查节奏')
        slowdownActive.value = false
      }
      else {
        toastStore.info('当前没有生效中的异常降速')
      }
    }
  }
  catch (err: any) {
    toastStore.warning(err?.response?.data?.error || err.message || '取消失败')
  }
  finally {
    slowdownClearing.value = false
  }
}

function resetDashboardState() {
  lastBagFetchAt.value = 0
  localUptime.value = 0
  lastRipeAtByGid.clear()
  slowdownActive.value = false
  slowdownRemainSec.value = 0
  slowdownDelaySec.value = 0
  watchlistRipe.value = []
}

const OP_META: Record<string, { label: string, icon: string, color: string }> = {
  harvest: { label: '收获', icon: 'i-carbon-crop-growth', color: 'text-green-500' },
  water: { label: '浇水', icon: 'i-carbon-rain-drop', color: 'text-blue-400' },
  weed: { label: '除草', icon: 'i-carbon-cut', color: 'text-yellow-500' },
  bug: { label: '除虫', icon: 'i-carbon-pest', color: 'text-red-400' },
  farming: { label: '一键务农', icon: 'i-carbon-clean', color: 'text-teal-500' },
  fertilize: { label: '施肥', icon: 'i-carbon-chemistry', color: 'text-emerald-500' },
  plant: { label: '种植', icon: 'i-carbon-tree', color: 'text-lime-500' },
  remove: { label: '铲除', icon: 'i-carbon-trash-can', color: 'text-stone-500' },
  steal: { label: '偷菜', icon: 'i-carbon-run', color: 'text-orange-500' },
  helpWater: { label: '帮浇水', icon: 'i-carbon-rain-drop', color: 'text-blue-300' },
  goldenBugClear: { label: '清黄金虫', icon: 'i-carbon-clean', color: 'text-amber-500' },
  goldenBugPut: { label: '放黄金虫', icon: 'i-carbon-pest', color: 'text-yellow-500' },
  helpWeed: { label: '帮除草', icon: 'i-carbon-cut', color: 'text-yellow-400' },
  helpBug: { label: '帮除虫', icon: 'i-carbon-pest', color: 'text-red-300' },
  taskClaim: { label: '任务', icon: 'i-carbon-task-complete', color: 'text-indigo-500' },
  sell: { label: '出售', icon: 'i-carbon-shopping-cart', color: 'text-pink-500' },
  tongQiGift: { label: '同气礼包', icon: 'i-carbon-gift', color: 'text-rose-500' },
}

const filteredOperations = computed(() => {
  const operations = status.value?.operations || {}
  const result: Record<string, number> = {}

  for (const key of Object.keys(operations)) {
    if (key !== 'upgrade' && key !== 'levelUp')
      result[key] = operations[key]
  }

  return result
})

function getEventLabel(event: string) {
  return RANCH_LOG_EVENT_LABELS[event] || eventLabelMap[event] || event
}

function updateRuntimeCounters() {
  if (!connected.value)
    return
  localUptime.value++
  tickWatchlist(Date.now())
  if (slowdownActive.value && slowdownRemainSec.value > 0) {
    slowdownRemainSec.value--
    if (slowdownRemainSec.value <= 0)
      slowdownActive.value = false
  }
}

watch(status, (snapshot) => {
  localUptime.value = snapshot?.uptime || 0
  slowdownActive.value = connected.value && snapshot?.slowdown?.active === true
  slowdownRemainSec.value = snapshot?.slowdown?.remainSec || 0
  slowdownDelaySec.value = snapshot?.slowdown?.recommendedDelaySec || 0
  const wakeMin = Number(snapshot?.watchlistWakeBeforeMinutes)
  watchlistWindowMinutes.value = wakeMin > 0 ? wakeMin : 1
  updateWatchlist(connected.value && Array.isArray(snapshot?.watchlistRipe) ? snapshot.watchlistRipe : [])
}, { immediate: true })

function friendActivityLabel(message: string, meta?: { event?: string, friendGid?: unknown }) {
  if (meta?.event !== 'friend_activity_evidence')
    return message
  const id = meta.friendGid
  if (typeof id === 'number' ? !Number.isSafeInteger(id) || id <= 0 : typeof id !== 'string' || !/^[1-9]\d{0,18}$/.test(id))
    return message
  const label = `GID:${id}`
  return new RegExp(`${label}(?![0-9])`).test(message) ? message : `${message} · ${label}`
}

function getLogTagClass(tag: string) {
  if (tag === '错误')
    return 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300'
  if (tag === '系统')
    return 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
  if (tag === '活动')
    return 'bg-violet-100 text-violet-700 dark:bg-violet-900/30 dark:text-violet-300'
  if (tag === '警告')
    return 'bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-300'
  return 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300'
}

function getLogMsgClass(tag: string) {
  if (tag === '错误')
    return 'text-red-600 dark:text-red-400'
  return 'text-gray-700 dark:text-gray-300'
}

function formatLogTime(timeStr: string, ts?: number) {
  // 优先用数字时间戳在浏览器本地时区格式化；服务端格式化的 time 字符串是服务器时区，
  // 与今日事件（浏览器时区）相差一个时区偏移，会让运行日志看起来"时间不对"。
  if (ts && Number.isFinite(ts) && ts > 0) {
    const d = new Date(ts)
    const pad = (v: number) => String(v).padStart(2, '0')
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  }
  if (!timeStr)
    return ''
  const parts = timeStr.split(' ')
  return parts.length > 1 ? parts[1] : timeStr
}

function getOpName(key: string | number) {
  return OP_META[String(key)]?.label || String(key)
}

function getOpIcon(key: string | number) {
  return OP_META[String(key)]?.icon || 'i-carbon-circle-dash'
}

function getOpColor(key: string | number) {
  return OP_META[String(key)]?.color || 'text-gray-400'
}

function getExpPercent(progress: any) {
  if (!progress || !progress.needed)
    return 0
  return Math.min(100, Math.max(0, (progress.current / progress.needed) * 100))
}

interface DailyEvent {
  id?: string
  at: number
  level: 'info' | 'warn' | 'error'
  type: string
  message: string
  count?: number
  category?: string
}

const dailyEvents = ref<DailyEvent[]>([])
let dailyEventsRequestId = 0
const dailyEventCategory = ref('')
const dailyEventCategories = [{ label: '全部分类', value: '' }, ...Object.entries(AUTOMATION_CATEGORY_LABELS).map(([value, label]) => ({ label, value }))]
const dailyEventPageSize = 50
const dailyEventLimit = ref(dailyEventPageSize)
const filteredDailyEvents = computed(() => dailyEvents.value.filter(event => !dailyEventCategory.value || getDailyEventCategory(event) === dailyEventCategory.value).reverse())
const visibleDailyEvents = computed(() => filteredDailyEvents.value.slice(0, dailyEventLimit.value))
watch(dailyEventCategory, () => {
  dailyEventLimit.value = dailyEventPageSize
})
watch(currentAccountId, () => {
  dailyEventCategory.value = ''
  dailyEventLimit.value = dailyEventPageSize
  dailyEvents.value = []
  dailyEventsRequestId += 1
})
const downloadingDailyEvents = ref(false)
const downloadingStealEvents = ref(false)

async function fetchDailyEvents() {
  if (!currentAccountId.value)
    return
  const requestedId = String(currentAccountId.value)
  const requestId = ++dailyEventsRequestId
  try {
    const { data } = await api.get('/api/daily-events', { headers: { 'x-account-id': requestedId } })
    if (requestId === dailyEventsRequestId && String(currentAccountId.value) === requestedId && data?.ok)
      dailyEvents.value = data.data?.events || []
  }
  catch { /* 事件日志拉取失败不影响面板 */ }
}

async function downloadDailyEventFile(endpoint: string, fallbackName: string, successMessage: string) {
  const requestedId = String(currentAccountId.value)
  const response = await api.get(endpoint, {
    headers: { 'x-account-id': requestedId },
    responseType: 'blob',
  })
  const disposition = String(response.headers?.['content-disposition'] || '')
  const matchedName = disposition.match(/filename="?([\w.-]+)"?/i)?.[1]
  const blob = response.data instanceof Blob
    ? response.data
    : new Blob([response.data], { type: 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = matchedName || fallbackName
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(url)
  toastStore.success(successMessage)
}

async function downloadDailyEventLog() {
  if (!currentAccountId.value || downloadingDailyEvents.value)
    return

  downloadingDailyEvents.value = true
  try {
    await downloadDailyEventFile(
      '/api/daily-events/download',
      `farm-events-${new Date().toISOString().slice(0, 10)}.txt`,
      '今日事件日志已下载（内容已脱敏）',
    )
  }
  catch (error: any) {
    const message = error?.response?.data?.error || error?.message || '请求失败'
    toastStore.error(`下载失败: ${message}`)
  }
  finally {
    downloadingDailyEvents.value = false
  }
}

async function downloadStealEventLog() {
  if (!currentAccountId.value || downloadingStealEvents.value)
    return

  downloadingStealEvents.value = true
  try {
    await downloadDailyEventFile(
      '/api/daily-events/steal-download',
      `farm-steal-events-${new Date().toISOString().slice(0, 10)}.txt`,
      '偷菜/被偷日志已下载（保留好友昵称）',
    )
  }
  catch (error: any) {
    const message = error?.response?.data?.error || error?.message || '请求失败'
    toastStore.error(`下载失败: ${message}`)
  }
  finally {
    downloadingStealEvents.value = false
  }
}

const EVENT_LEVEL_STYLE: Record<string, string> = {
  info: 'text-gray-600 dark:text-gray-300',
  warn: 'text-amber-600 dark:text-amber-400',
  error: 'text-red-600 dark:text-red-400',
}
const EVENT_TYPE_LABELS: Record<string, string> = {
  ...Object.fromEntries(Object.entries(AUTOMATION_CATEGORY_LABELS).map(([key, label]) => [`auto_${key}`, label])),
  harvest: '收菜',
  plant: '播种',
  steal: '偷菜',
  farming: '务农',
  kickout: '被踢',
  breaker: '熔断',
  slowdown: '安全降速',
  harvest_failed: '收菜异常',
  plant_failed: '播种异常',
  farming_failed: '务农异常',
  friend_online: '好友上线',
}

function formatEventTime(ts: number) {
  const d = new Date(ts)
  const pad = (v: number) => String(v).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

async function refreshBag(force = false) {
  if (!currentAccountId.value || !currentAccount.value?.running || !currentStatusReady.value || !status.value?.connection?.connected)
    return
  const now = Date.now()
  if (!force && now - lastBagFetchAt.value < 2500)
    return

  lastBagFetchAt.value = now
  await bagStore.fetchBag(currentAccountId.value)
}

function refreshLogs() {
  if (!currentAccountId.value || !currentAccount.value)
    return
  return statusStore.fetchLogs(currentAccountId.value, {
    module: filter.module || undefined,
    event: filter.event || undefined,
    keyword: filter.keyword || undefined,
    isWarn: filter.isWarn === 'warn' ? true : filter.isWarn === 'info' ? false : undefined,
  })
}

async function refresh(forceReloadLogs = false) {
  const id = currentAccountId.value
  if (!id || !currentAccount.value)
    return
  // 全局状态由侧栏订阅和轮询。日志筛选不应额外请求背包、连接或事件。
  await Promise.allSettled([
    !realtimeConnected.value && statusStore.fetchAccountLogs(id),
    (forceReloadLogs || hasActiveLogFilter.value || !realtimeConnected.value) && refreshLogs(),
    refreshBag(),
    fetchDailyEvents(),
  ])
}

function onLogFilterChange() {
  void refreshLogs()
}

function onLogSearchTrigger() {
  void refreshLogs()
}

watch(currentAccountId, () => {
  statusStore.clearAccountScopedData()
  bagStore.clearBag()
  resetDashboardState()
  loginFlowSeq++
  reloginBusy.value = false
  showReloginModal.value = false
})

// 本地记住的 id 可能先于账号列表到达，必须等真实账号就绪再首次加载。
watch(() => currentAccount.value?.id, async (id) => {
  if (!id)
    return
  await refresh(true)
  scrollToNewest()
})

watch(() => status.value?.connection?.connected, (connected) => {
  if (connected)
    refreshBag(true)
})

watch(() => JSON.stringify(status.value?.operations || {}), (next, prev) => {
  if (!realtimeConnected.value || next === prev)
    return
  refreshBag()
})

watch(() => filter.keyword, (value, previous) => {
  if (!value && previous)
    void refreshLogs()
})

watch(hasActiveLogFilter, (enabled) => {
  statusStore.setRealtimeLogsEnabled(!enabled)
}, { flush: 'sync' })

function onLogScroll(event: Event) {
  const element = event.target as HTMLElement
  if (!element)
    return
  // 新日志在顶部：停留在顶部附近才自动跟随
  autoScroll.value = element.scrollTop < 50
}

async function clearLogs() {
  if (!currentAccountId.value)
    return

  clearingLogs.value = true
  try {
    const { data } = await api.delete('/api/logs')
    if (data?.ok) {
      toastStore.success('日志已清空')
      await refresh(true)
    }
    else {
      toastStore.error(`清空失败: ${data?.error || '未知错误'}`)
    }
  }
  catch (error: any) {
    const message = error?.response?.data?.error || error?.message || '请求失败'
    toastStore.error(`清空失败: ${message}`)
  }
  finally {
    clearingLogs.value = false
  }
}

watch(allLogs, () => {
  nextTick(() => {
    if (logContainer.value && autoScroll.value)
      logContainer.value.scrollTop = 0
  })
}, { deep: true })

function scrollToNewest() {
  nextTick(() => {
    if (logContainer.value)
      logContainer.value.scrollTop = 0
  })
}

onMounted(async () => {
  statusStore.setRealtimeLogsEnabled(!hasActiveLogFilter.value)
  await refresh()
  scrollToNewest()
})

onBeforeUnmount(() => {
  dailyEventsRequestId++
  loginFlowSeq++
  statusStore.setRealtimeLogsEnabled(true)
})

// Auto refresh fallback every 10s (WS 断开或启用筛选时回退 HTTP)
useIntervalFn(refresh, 10000)
// Countdown timer (every 1s)
useIntervalFn(updateRuntimeCounters, 1000)
</script>

<template>
  <div v-if="currentStatusReady && status?.sessionUpgrade?.requiresRescan" class="mb-4 flex flex-wrap items-center justify-between gap-3 border border-amber-300 rounded-xl bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200" role="status">
    <p>更新已保留旧游戏连接。新通信控制需要重新建立连接后生效。{{ currentAccount?.platform === 'wx' ? '请为此账号重新扫码，新授权会替换旧连接。' : '请更新登录码后重启此账号。' }}</p>
    <BaseButton v-if="currentAccount?.platform === 'wx'" variant="secondary" @click="rescanFromHome">
      重新扫码并更新连接
    </BaseButton>
  </div>
  <div class="dashboard-content flex flex-col gap-4">
    <ProgramUpdateNotice />
    <div
      v-if="slowdownActive"
      class="flex flex-wrap items-center justify-between gap-3 border border-amber-300 rounded-lg bg-amber-50 px-4 py-3 dark:border-amber-700 dark:bg-amber-900/20"
    >
      <div class="flex items-center gap-2 text-sm text-amber-800 dark:text-amber-200">
        <div class="i-carbon-warning-alt text-lg" />
        <span>
          请求异常降速中：普通巡查放缓到约 {{ slowdownDelaySec }} 秒级，自己收获、重点在线监控和成熟到点动作保持运行；约
          <span class="font-bold font-mono">{{ formatDuration(slowdownRemainSec) }}</span>
          后恢复常规节奏
        </span>
      </div>
      <button
        class="rounded bg-amber-500 px-3 py-1.5 text-xs text-white transition hover:bg-amber-600 disabled:opacity-50"
        :disabled="slowdownClearing"
        @click="clearSlowdown"
      >
        {{ slowdownClearing ? '取消中…' : '取消降速' }}
      </button>
    </div>
    <div class="dashboard-cards grid gap-4">
      <FarmHeader :title="displayName" :level="status?.status?.level" :state="accountState" :active="connected">
        <template #hint>
          <span v-if="connected" class="runtime inline-flex items-center gap-1.5 text-xs tabular-nums">
            <span class="i-carbon-time" />已运行 {{ formatDuration(localUptime) }}
          </span>
        </template>
        <div v-if="connected && status?.levelProgress?.needed" class="experience mt-4 max-w-sm">
          <div class="flex flex-wrap items-baseline justify-between gap-1 text-xs">
            <span>升级进度</span>
            <strong class="tabular-nums">{{ status.levelProgress.current }} / {{ status.levelProgress.needed }}</strong>
          </div>
          <progress class="level-track" :value="getExpPercent(status.levelProgress)" max="100" aria-label="升级进度" />
          <div class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <span>经验 {{ expRate }}</span>
            <span v-if="timeToLevel" title="按本次运行的经验获取速度估算，未计入尚未收获的作物">{{ timeToLevel }}</span>
          </div>
        </div>
        <p v-else-if="currentAccountNeedsRescan" class="mt-3 text-sm">
          微信授权已失效，请重新扫码。
        </p>
        <p v-else-if="!currentAccountId" class="mt-3 text-sm">
          从右上角添加农场账号。
        </p>
        <p v-else-if="recoveryText" class="mt-3 break-words text-sm" role="status">
          {{ recoveryText }}。可在「设置 → 自动控制」调整微信断线自动恢复。
        </p>
        <p v-else-if="currentAccountDisconnected" class="mt-3 text-sm">
          {{ currentAccount?.running ? '连接暂时中断，等待恢复。' : '账号未运行，可在设置中启动。' }}
        </p>
        <p v-if="connected && currentAccountNeedsRescan" class="mt-2 text-sm">
          当前连接仍在线，请更新下次登录所需的授权。
        </p>
        <template v-if="currentAccount?.platform === 'wx'" #actions>
          <button type="button" class="farm-action" :disabled="reloginBusy || showReloginModal" title="优先恢复现有连接，确认离线后再尝试登录" @click="reloginFromHome">
            <span class="i-carbon-renew" />{{ reloginBusy ? '登录中…' : '重新登录' }}
          </button>
          <button type="button" class="farm-action" :class="{ primary: currentAccountNeedsRescan }" :disabled="showReloginModal" title="直接用微信扫码为当前账号更换授权" @click="rescanFromHome">
            <span class="i-carbon-qr-code" />重新扫码授权
          </button>
          <button v-if="currentAccountNeedsRescan" type="button" class="farm-action" :disabled="showReloginModal" title="打开自助页面，可把新二维码推送到手机" @click="openWxLoginHelp">
            需重新扫码·发到手机
          </button>
        </template>
      </FarmHeader>
      <CheckCountdowns />
    </div>

    <ResourceBalances
      :balances="status?.status" :gold-gained="status?.sessionGoldGained" :coupon-gained="status?.sessionCouponGained"
      :items="dashboardItems" :ready="!!currentAccountId && bagStore.loadedAccountId === currentAccountId"
      :inventory-error="bagStore.error"
    />
    <RequestProfile v-if="status" :profile="status.requestProfile" :runtime="status.sessionRuntime" :upgrading="!!status.sessionUpgrade" />

    <div class="dashboard-cards grid gap-4">
      <div class="min-w-0 flex flex-col">
        <div class="logs-panel ui-card min-w-0 flex flex-1 flex-col rounded-2xl p-4 lg:p-5">
          <div class="mb-4 min-w-0 flex flex-col gap-3">
            <h3 class="flex items-center gap-2 whitespace-nowrap text-base font-semibold">
              <div class="i-carbon-document text-[var(--theme-primary)]" />
              <span>运行日志</span>
              <span v-if="allLogs.length" class="rounded-md bg-[var(--surface-3)] px-2 py-0.5 text-xs tabular-nums">{{ allLogs.length }}</span>
            </h3>

            <div class="log-controls grid items-center gap-2 text-sm">
              <BaseSelect
                v-model="filter.module"
                :options="modules"
                class="min-w-0"
                @change="onLogFilterChange"
              />

              <BaseSelect
                v-model="filter.event"
                :options="events"
                class="min-w-0"
                @change="onLogFilterChange"
              />

              <BaseSelect
                v-model="filter.isWarn"
                :options="logLevels"
                class="min-w-0"
                @change="onLogFilterChange"
              />

              <BaseInput
                v-model="filter.keyword"
                placeholder="搜索日志"
                aria-label="搜索日志"
                class="min-w-0"
                clearable
                @keyup.enter="onLogSearchTrigger"
              />

              <BaseButton
                variant="primary"
                size="sm"
                aria-label="搜索日志"
                @click="onLogSearchTrigger"
              >
                <div class="i-carbon-search" />
              </BaseButton>

              <BaseButton
                variant="secondary"
                size="sm"
                :loading="clearingLogs"
                @click="clearLogs"
              >
                <div class="i-carbon-trash-can mr-1" />
                清空
              </BaseButton>
            </div>
          </div>

          <div ref="logContainer" class="log-body min-h-52 flex-1 overflow-y-auto text-sm leading-relaxed" @scroll="onLogScroll">
            <div v-if="!allLogs.length" class="py-8 text-center text-gray-400">
              <div class="i-carbon-document-blank mx-auto mb-3 text-3xl text-gray-300" />
              <div class="text-sm text-gray-500 dark:text-gray-400">
                暂无日志
              </div>
              <div class="mt-1 text-xs text-gray-400">
                运行账号后，这里会持续追加巡查、种植、任务和出售记录。
              </div>
            </div>
            <div v-for="log in allLogs" :key="logRowKey(log)" class="log-entry">
              <time class="log-time">{{ formatLogTime(log.time, log.ts) }}</time>
              <div class="[overflow-wrap:anywhere] min-w-0">
                <span class="mr-2 rounded px-1.5 py-0.5 text-xs font-bold" :class="getLogTagClass(log.tag)">{{ log.tag }}</span>
                <span v-if="log.meta?.event" class="mr-2 rounded bg-blue-50 px-1.5 py-0.5 text-xs text-blue-500 dark:bg-blue-900/20 dark:text-blue-400">{{ getEventLabel(log.meta.event) }}</span>
                <span v-if="log.meta?.automationCategory && AUTOMATION_CATEGORY_LABELS[log.meta.automationCategory] !== log.tag" class="mr-2 text-xs text-violet-500">{{ AUTOMATION_CATEGORY_LABELS[log.meta.automationCategory] || '' }}</span>
                <span :class="getLogMsgClass(log.tag)">{{ friendActivityLabel(log.msg, log.meta) }}</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div class="min-w-0 flex flex-col gap-4">
        <DailyEarnings
          v-if="currentStatusReady && status?.farmDailyEarnings"
          :data="status.farmDailyEarnings"
          class="ui-card rounded-2xl p-4"
        />

        <div class="ui-card flex-1 rounded-2xl p-4">
          <h3 class="mb-3 flex items-center gap-2 text-lg font-medium">
            <div class="i-carbon-chart-column" />
            <span>今日统计</span>
          </h3>
          <div v-if="currentAccountDisconnected" class="ui-subtle-panel flex flex-col items-center justify-center gap-4 rounded-lg p-10 text-center text-gray-500">
            <div class="i-carbon-connection-signal-off text-4xl text-gray-400" />
            <div class="flex flex-col">
              <div class="text-lg text-gray-700 font-medium dark:text-gray-300">
                账号未登录
              </div>
              <div class="mt-1 text-sm text-gray-400">
                请先运行账号或检查网络连接。
              </div>
            </div>
          </div>
          <div v-else-if="!Object.keys(filteredOperations).length" class="ui-subtle-panel flex flex-col items-center justify-center gap-3 rounded-lg p-8 text-center">
            <div class="i-carbon-chart-column text-3xl text-gray-300" />
            <div class="text-sm text-gray-600 font-medium dark:text-gray-300">
              暂无主动作统计
            </div>
            <div class="text-xs text-gray-400">
              通常是刚启动、刚切换账号，或本轮巡查尚未完成。
            </div>
          </div>
          <div v-else class="grid grid-cols-2 gap-2 2xl:gap-3">
            <div
              v-for="(val, key) in filteredOperations"
              :key="key"
              class="ui-subtle-panel flex items-center justify-between rounded-lg px-3 py-2"
            >
              <div class="flex items-center gap-2">
                <div class="text-base 2xl:text-lg" :class="[getOpIcon(key), getOpColor(key)]" />
                <div class="text-xs text-gray-500 2xl:text-sm">
                  {{ getOpName(key) }}
                </div>
              </div>
              <div class="text-sm font-bold 2xl:text-base">
                {{ val }}
              </div>
            </div>
          </div>
        </div>
      </div>

      <div v-if="watchlistRipe.length" class="ui-card col-span-full min-w-0 rounded-2xl p-4">
        <h3 class="mb-3 flex items-center gap-2 text-lg font-medium">
          <div class="i-carbon-star-filled text-yellow-500" />
          <span>重点监控</span>
          <span class="ml-auto text-xs text-gray-400 font-normal">在线时敏捷监控；其余按已知成熟时间执行</span>
        </h3>
        <div class="space-y-1.5">
          <div
            v-for="item in watchlistRipe"
            :key="item.gid"
            class="ui-subtle-panel flex items-center justify-between rounded-lg px-3 py-2"
          >
            <div class="min-w-0 flex items-center gap-2">
              <span class="truncate text-sm text-gray-700 dark:text-gray-200">{{ item.name }}</span>
              <span
                v-if="item.inWindow"
                class="shrink-0 rounded bg-emerald-100 px-1.5 py-0.5 text-xs text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300"
                :title="`已进入 ${watchlistWindowMinutes} 分钟自然成熟布控窗口；按成熟时刻执行，不进行施肥趋势追踪`"
              >成熟观察</span>
            </div>
            <div class="text-sm font-bold font-mono" :class="item.inWindow ? 'text-emerald-500' : 'text-gray-500'">
              {{ item.remainSec > 0 ? formatDuration(item.remainSec) : '已成熟，抢收中' }}
            </div>
          </div>
        </div>
      </div>

      <div class="ui-card col-span-full min-w-0 rounded-2xl p-4">
        <h3 class="mb-3 flex items-center gap-2 text-lg font-medium">
          <div class="i-carbon-list-checked" />
          <span>今日事件</span>
          <div class="ml-auto flex flex-wrap items-center justify-end gap-2">
            <span class="text-xs text-gray-400 font-normal">动作与重要事件 · 当天最近 500 条</span>
            <BaseSelect v-model="dailyEventCategory" :options="dailyEventCategories" class="w-28" />
            <BaseButton
              variant="secondary"
              size="sm"
              :loading="downloadingDailyEvents"
              :disabled="!currentAccountId"
              title="下载可分享的脱敏日志"
              @click="downloadDailyEventLog"
            >
              <div class="i-carbon-download mr-1" />
              下载日志
            </BaseButton>
            <BaseButton
              variant="secondary"
              size="sm"
              :loading="downloadingStealEvents"
              :disabled="!currentAccountId"
              title="仅导出偷菜和被偷事件，并保留好友昵称"
              @click="downloadStealEventLog"
            >
              <div class="i-carbon-download mr-1" />
              偷菜/被偷日志
            </BaseButton>
          </div>
        </h3>
        <div v-if="!visibleDailyEvents.length" class="ui-subtle-panel rounded-lg p-6 text-center text-sm text-gray-400">
          {{ dailyEvents.length ? '该分类暂无已执行动作' : '今天还没有记录到事件' }}
        </div>
        <div v-else class="max-h-80 overflow-y-auto pr-1 space-y-1.5">
          <div
            v-for="(ev, index) in visibleDailyEvents"
            :key="ev.id || `${ev.at}-${ev.type}-${index}`"
            class="ui-subtle-panel flex flex-wrap items-start gap-2 rounded-lg px-3 py-1.5"
          >
            <span class="shrink-0 text-xs text-gray-400 font-mono">{{ formatEventTime(ev.at) }}</span>
            <span
              v-if="EVENT_TYPE_LABELS[ev.type] || ev.level !== 'info'"
              class="max-w-full break-all rounded px-1.5 py-0.5 text-xs"
              :class="ev.level === 'error' ? 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300' : ev.level === 'warn' ? 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300' : 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300'"
            >{{ EVENT_TYPE_LABELS[ev.type] || ev.type }}</span>
            <span class="min-w-0 grow basis-40 break-words text-xs" :class="EVENT_LEVEL_STYLE[ev.level] || EVENT_LEVEL_STYLE.info">
              {{ ev.message }}<span v-if="ev.count && ev.count > 1" class="ml-1 text-gray-400">×{{ ev.count }}</span>
            </span>
          </div>
        </div>
        <BaseButton
          v-if="visibleDailyEvents.length < filteredDailyEvents.length"
          type="button"
          variant="secondary"
          class="mt-2"
          @click="dailyEventLimit += dailyEventPageSize"
        >
          加载更多（{{ visibleDailyEvents.length }}/{{ filteredDailyEvents.length }}）
        </BaseButton>
      </div>
    </div>
  </div>

  <AccountDialog
    :show="showReloginModal"
    :edit-data="currentAccount"
    initial-tab="wx"
    @close="showReloginModal = false"
    @saved="onAccountSaved"
  />
</template>

<style scoped>
.dashboard-content {
  container: dashboard / inline-size;
}
.dashboard-cards {
  grid-template-columns: minmax(0, 1fr);
}
@container dashboard (min-width: 50rem) {
  .dashboard-cards {
    grid-template-columns: minmax(0, 1.9fr) minmax(20rem, 1fr);
  }
}
.experience,
.runtime {
  color: color-mix(in srgb, var(--theme-text) 85%, var(--muted-text));
}
.level-track {
  width: 100%;
  height: 0.5rem;
  display: block;
  margin-top: 0.5rem;
  border-radius: 1rem;
  overflow: hidden;
  appearance: none;
  background: var(--surface-border);
}
.level-track::-webkit-progress-bar {
  background: transparent;
}
.level-track::-webkit-progress-value {
  background: var(--theme-gradient);
  border-radius: 1rem;
}
.level-track::-moz-progress-bar {
  background: var(--theme-gradient);
  border-radius: 1rem;
}
.logs-panel {
  container: logs / inline-size;
}
.log-body {
  max-height: clamp(18rem, 55vh, 38rem);
  scrollbar-gutter: stable;
}
.log-entry {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 0.9rem;
  padding: 0.68rem 0.18rem;
  border-top: 1px solid var(--surface-border);
}
.log-time {
  padding-top: 0.18rem;
  font-size: 0.76rem;
  color: var(--muted-text);
  font-variant-numeric: tabular-nums;
}
.log-controls {
  grid-template-columns: repeat(3, minmax(0, 1fr)) minmax(0, 1.3fr) auto auto;
}
@container logs (max-width: 39rem) {
  .log-controls {
    grid-template-columns: repeat(3, minmax(0, 1fr)) auto auto;
  }
  .log-controls > :nth-child(3) {
    grid-column: 3 / -1;
  }
  .log-controls > :nth-child(4) {
    grid-column: 1 / 4;
  }
}
@container logs (max-width: 29rem) {
  .log-controls {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .log-controls > :nth-child(3),
  .log-controls > :nth-child(4) {
    grid-column: auto;
  }
  .log-entry {
    gap: 0.5rem;
    font-size: 0.8rem;
  }
  .log-time {
    font-size: 0.7rem;
  }
}
</style>
