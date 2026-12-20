<script setup lang="ts">
import type { FriendTabKey } from '@/components/friends/FriendsTabs.vue'
import { useIntervalFn } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import api from '@/api'
import ConfirmModal from '@/components/ConfirmModal.vue'
import FriendItems from '@/components/friends/FriendItems.vue'
import FriendsFriendList from '@/components/friends/FriendsFriendList.vue'
import FriendsPageHeader from '@/components/friends/FriendsPageHeader.vue'
import FriendsSyncSettings from '@/components/friends/FriendsSyncSettings.vue'
import FriendsTabs from '@/components/friends/FriendsTabs.vue'
import { useAccountStore } from '@/stores/account'
import { useFriendStore } from '@/stores/friend'
import { useStatusStore } from '@/stores/status'
import { useToastStore } from '@/stores/toast'
import { formatGoldAmount } from '@/utils/number-format'

const GID_BATCH_SEPARATOR_RE = /[,，\s]+/
const DAY_MS = 86_400_000
const ACTIVE_EVIDENCE_MS = 30 * 60_000
const MAX_INACTIVE_DAYS = 3650
type LoginFilter = 'all' | 'inactive' | 'unknown'

const accountStore = useAccountStore()
const friendStore = useFriendStore()
const statusStore = useStatusStore()
const toast = useToastStore()
const { currentAccountId, currentAccount } = storeToRefs(accountStore)
const {
  friends,
  loading,
  dogInfoLoading,
  deletingFriendAccounts,
  friendLands,
  friendLandsLoading,
  blacklist,
  watchlist,
  watchlistMeta,
  watchlistNotify,
  autoBadList,
  autoBadTarget,
  interactRecords,
  interactLoading,
  interactError,
  knownFriendGids,
  knownFriendGidSyncCooldownSec,
  friendsListCacheTtlSec,
  knownFriendSettingsLoading,
  knownFriendSettingsSaving,
} = storeToRefs(friendStore)
const { status, loading: statusLoading, currentStatusReady } = storeToRefs(statusStore)

const TABS = [
  { key: 'friends', label: '好友列表', icon: 'i-carbon-user-multiple' },
  { key: 'blacklist', label: '好友黑名单', icon: 'i-carbon-list-blocked' },
  { key: 'visitors', label: '最近访客', icon: 'i-carbon-user-activity' },
] as const

const activeTab = ref<FriendTabKey>('friends')
const showConfirm = ref(false)
const confirmMessage = ref('')
const confirmLoading = ref(false)
const pendingAction = ref<(() => Promise<any>) | null>(null)
const friendToDelete = ref<{ accountId: string, gid: number, name: string } | null>(null)
const avatarErrorKeys = ref<Set<string>>(new Set())
const searchKeyword = ref('')
const localKnownFriendGidSyncCooldownSec = ref(300)
const localFriendsListCacheTtlSec = ref(60)
const showBatchAddGidModal = ref(false)
const batchGidInput = ref('')
const showGidListModal = ref(false)
const gidSearchKeyword = ref('')
const interactFilter = ref('all')
const interactFilters = [
  { key: 'all', label: '全部' },
  { key: 'steal', label: '偷菜' },
  { key: 'help', label: '帮忙' },
  { key: 'bad', label: '捣乱' },
]
const dogFilter = ref<'all' | 'noGuardDog' | 'guardDog'>('all')
const loginFilter = ref<LoginFilter>('all')
const inactiveDays = ref<number | string>(10)
const filterNow = ref(Date.now())
const validInactiveDays = computed(() => typeof inactiveDays.value === 'number'
  && Number.isInteger(inactiveDays.value) && inactiveDays.value >= 1 && inactiveDays.value <= MAX_INACTIVE_DAYS)

function setLoginFilter(event: Event) {
  loginFilter.value = (event.target as HTMLSelectElement).value as LoginFilter
}

function setInactiveDays(event: Event) {
  const input = event.target as HTMLInputElement
  inactiveDays.value = Number.isNaN(input.valueAsNumber) ? '' : input.valueAsNumber
}
const dogFilters = [
  { key: 'all', label: '全部' },
  { key: 'noGuardDog', label: '无护主犬' },
  { key: 'guardDog', label: '有护主犬' },
] as const
const expandedFriends = ref<Set<string>>(new Set())
const currentPage = ref(1)
const pageSize = 25

const isQqAccount = computed(() => {
  const acc = currentAccount.value
  if (!acc)
    return false
  const platform = String(acc.platform || 'qq').toLowerCase()
  return platform === 'qq'
})

const knownFriendGidCount = computed(() => knownFriendGids.value.length)
const knownFriendGidSet = computed(() => new Set(knownFriendGids.value.map(Number)))
const friendsByGid = computed(() => new Map(friends.value.map(f => [Number(f.gid), f] as const)))
const blacklistGidSet = computed(() => new Set(blacklist.value.map(item => Number(item.gid))))
const watchlistGidSet = computed(() => new Set(watchlist.value.map(item => Number(item.gid))))

// 重点名单管理块条目：名称/头像由后端本地构建返回空值，这里与已加载好友
// 列表拼接补齐；列表为空/账号停止时只显示 GID，操作不受影响。
const watchlistManageItems = computed(() =>
  watchlist.value.map((item: any) => {
    const gid = Number(item.gid)
    const known = friendsByGid.value.get(gid)
    return {
      gid,
      name: String(item.name || known?.name || known?.remark || ''),
      avatarUrl: String(item.avatarUrl || (known ? getFriendAvatar(known) : '')),
      paused: item.paused === true,
      pausedAt: Number(item.pausedAt) || 0,
      trailingFailures: Number(item.trailingFailures) || 0,
    }
  }),
)

// 意图通知三态：已生效（Worker 已消费）/ 待应用（账号真实运行中）/
// 待运行（账号停止，启动后自动应用）。文案以账号实际运行状态为准；
// notifyAttempted 只表示"尝试过通知"这一事实，不代理运行态，也不代表
// 已送达或已消费。
const watchlistNotifyText = computed(() => {
  const notify = watchlistNotify.value
  if (!notify.saved)
    return ''
  const meta = watchlistMeta.value
  if (meta.opSeq > 0 && meta.consumedOpSeq >= meta.opSeq)
    return '已生效'
  return currentAccount.value?.running
    ? '已保存，等待运行中的账号应用'
    : '已保存（账号未运行，启动后自动应用）'
})

async function handleResumeWatchlist(gid: number) {
  if (!currentAccountId.value)
    return
  const result = await friendStore.resumeWatchlist(currentAccountId.value, gid)
  if (!result.ok && !result.stale)
    toast.error('恢复巡田失败，请重试')
}

async function handleRemoveWatchlist(gid: number) {
  if (!currentAccountId.value)
    return
  const result = await friendStore.removeWatchlist(currentAccountId.value, gid)
  if (!result.ok && !result.stale)
    toast.error('移出重点名单失败，请重试')
}
const autoBadGidSet = computed(() => new Set(autoBadList.value.map(item => Number(item.gid))))

const filteredKnownFriendGids = computed(() => {
  const keyword = gidSearchKeyword.value.trim().toLowerCase()
  const list = knownFriendGids.value.map(gid => ({
    gid: Number(gid),
    synced: friendsByGid.value.has(Number(gid)),
  }))
  if (!keyword)
    return list
  return list.filter(item => String(item.gid).includes(keyword))
})

const syncedGidCount = computed(() => filteredKnownFriendGids.value.filter(item => item.synced).length)
const unsyncedGidCount = computed(() => filteredKnownFriendGids.value.filter(item => !item.synced).length)
// 重点名单管理块只依赖本地配置/镜像构建：停止+断开+普通好友数据为空时，
// 名单条目仍须可见可操作（恢复/移出），不得被离线分支遮蔽。
const hasAnyFriendData = computed(() =>
  friends.value.length > 0 || blacklist.value.length > 0 || interactRecords.value.length > 0
  || watchlist.value.length > 0,
)
const pageLoading = computed(() =>
  loading.value || statusLoading.value || (activeTab.value === 'visitors' && interactLoading.value),
)
const showInitialLoading = computed(() =>
  !!currentAccountId.value && pageLoading.value && !hasAnyFriendData.value,
)
const currentAccountDisconnected = computed(() =>
  currentStatusReady.value && !status.value?.connection?.connected,
)
const deletingFriend = computed(() => deletingFriendAccounts.value.has(String(currentAccountId.value || '')))
const friendDeletionDisabled = computed(() => deletingFriend.value || !currentAccount.value?.running || currentAccountDisconnected.value)

async function handleRemoveGidFromList(gid: number) {
  if (!currentAccountId.value)
    return
  await friendStore.removeKnownFriendGid(currentAccountId.value, gid)
}

async function handleRemoveUnsyncedGids() {
  if (!currentAccountId.value)
    return
  const unsyncedGids = filteredKnownFriendGids.value.filter(item => !item.synced).map(item => item.gid)
  if (unsyncedGids.length === 0) {
    toast.info('没有需要删除的未同步 GID')
    return
  }
  const result = await friendStore.removeUnsyncedKnownFriendGids(currentAccountId.value, unsyncedGids)
  if (result.ok && result.removedCount > 0) {
    toast.success(`已删除 ${result.removedCount} 个未同步的 GID`)
  }
}

function openGidListModal() {
  gidSearchKeyword.value = ''
  showGidListModal.value = true
}

function confirmAction(msg: string, action: () => Promise<any>) {
  confirmMessage.value = msg
  pendingAction.value = action
  showConfirm.value = true
}

async function onConfirm() {
  if (pendingAction.value) {
    try {
      confirmLoading.value = true
      await pendingAction.value()
    }
    catch (e: any) {
      toast.error(e?.message || '操作失败')
    }
    finally {
      confirmLoading.value = false
      pendingAction.value = null
      showConfirm.value = false
    }
  }
  else {
    showConfirm.value = false
  }
}

const sortedFriends = computed(() => {
  return [...friends.value].sort((a: any, b: any) => {
    const levelA = Number(a?.level || 0)
    const levelB = Number(b?.level || 0)
    return levelB - levelA
  })
})

const guardDogCount = computed(() =>
  sortedFriends.value.filter((friend: any) => Number(friend?.dogId) === 90021).length,
)
const noGuardDogCount = computed(() => sortedFriends.value.length - guardDogCount.value)

const dogFilteredFriends = computed(() => {
  if (dogFilter.value === 'guardDog')
    return sortedFriends.value.filter((friend: any) => Number(friend?.dogId) === 90021)
  if (dogFilter.value === 'noGuardDog')
    return sortedFriends.value.filter((friend: any) => Number(friend?.dogId) !== 90021)
  return sortedFriends.value
})

function hasLastLoginTime(value: unknown, now: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= now
}

function latestFriendTime(friend: any, now: number) {
  return Math.max(hasLastLoginTime(friend.lastLoginAt, now) ? friend.lastLoginAt : 0, hasLastLoginTime(friend.lastSeenAt, now) ? friend.lastSeenAt : 0)
}

const noLoginTimeData = computed(() => friends.value.length > 0
  && !friends.value.some(friend => latestFriendTime(friend, filterNow.value)))
const showLoginTimeHint = computed(() => loginFilter.value === 'unknown'
  || (loginFilter.value === 'inactive' && noLoginTimeData.value))

const matchingFriends = computed(() => {
  const keyword = searchKeyword.value.trim().toLowerCase()
  const now = loginFilter.value === 'all' ? 0 : filterNow.value
  const list = loginFilter.value === 'all'
    ? dogFilteredFriends.value
    : dogFilteredFriends.value.filter((friend: any) => {
        const at = latestFriendTime(friend, now)
        const known = at > 0
        if (loginFilter.value === 'unknown')
          return !known
        const isActive = Number.isFinite(friend.activeAt) && friend.activeAt >= now - ACTIVE_EVIDENCE_MS
          && friend.activeAt <= now
        return validInactiveDays.value && known && !friend.online && !isActive
          && now - at > Number(inactiveDays.value) * DAY_MS
      })
  if (!keyword)
    return list

  return list.filter((friend: any) => {
    const name = String(friend?.name || '').toLowerCase()
    const gid = String(friend?.gid || '')
    const uin = String(friend?.uin || '')
    const dogName = String(friend?.dogName || '').toLowerCase()
    return name.includes(keyword) || gid.includes(keyword) || uin.includes(keyword) || dogName.includes(keyword)
  })
})

const focusFilters = [
  { key: 'all', label: '好友', icon: 'i-carbon-user-multiple' },
  { key: 'steal', label: '可偷', icon: 'i-carbon-crop-growth' },
  { key: 'help', label: '可帮忙', icon: 'i-carbon-rain-drop' },
  { key: 'watch', label: '重点', icon: 'i-carbon-star' },
] as const
type FocusFilter = typeof focusFilters[number]['key']
const focusFilter = ref<FocusFilter>('all')

// 基于已拿到的摘要分组。黑名单仍可从全部与重点名单管理，不能计入可互动目标。
const groups = computed(() => {
  const result = { all: matchingFriends.value, steal: [] as any[], help: [] as any[], watch: [] as any[] }
  for (const friend of matchingFriends.value) {
    const gid = Number(friend.gid)
    if (watchlistGidSet.value.has(gid))
      result.watch.push(friend)
    if (blacklistGidSet.value.has(gid))
      continue
    const plant = friend.plant
    if (Number(plant?.stealNum) > 0)
      result.steal.push(friend)
    if (Number(plant?.dryNum) > 0 || Number(plant?.weedNum) > 0 || Number(plant?.insectNum) > 0)
      result.help.push(friend)
  }
  return result
})
const filteredFriends = computed(() => groups.value[focusFilter.value])

function resetFilters() {
  searchKeyword.value = ''
  dogFilter.value = 'all'
  loginFilter.value = 'all'
  focusFilter.value = 'all'
}

const totalPages = computed(() => Math.ceil(filteredFriends.value.length / pageSize) || 1)

const paginatedFriends = computed(() => {
  const start = (currentPage.value - 1) * pageSize
  const end = start + pageSize
  return filteredFriends.value.slice(start, end)
})

watch([searchKeyword, dogFilter, loginFilter, inactiveDays, focusFilter], () => {
  currentPage.value = 1
  filterNow.value = Date.now()
})

watch(totalPages, (pages) => {
  currentPage.value = Math.min(currentPage.value, pages)
})

const filteredInteractRecords = computed(() => {
  if (interactFilter.value === 'all')
    return interactRecords.value

  const actionTypeMap: Record<string, number> = {
    steal: 1,
    help: 2,
    bad: 3,
  }
  const targetActionType = actionTypeMap[interactFilter.value] || 0
  return interactRecords.value.filter((record: any) => Number(record?.actionType) === targetActionType)
})

const visibleInteractRecords = computed(() => filteredInteractRecords.value.slice(0, 50))

function loadData(id: string, running: boolean) {
  void friendStore.fetchWatchlist(id)
  if (!running)
    return
  avatarErrorKeys.value.clear()
  void friendStore.fetchFriends(id)
  void friendStore.fetchBlacklist(id)
  void friendStore.fetchAutoBad(id)
  void friendStore.fetchInteractRecords(id)
  if (isQqAccount.value)
    void friendStore.fetchKnownFriendSettings(id)
}

useIntervalFn(() => {
  filterNow.value = Date.now()
  // 10 秒过期的实时在线证据在这里撤销在线标记，回落到 30 秒快照兜底
  friendStore.expireOnlineEvidence()
  // 倒计时只计算当前可见的好友，展开过又收起的地块无需每秒整表复制。
  for (const gid of expandedFriends.value) {
    if (friendLands.value[gid]) {
      friendLands.value[gid] = friendLands.value[gid].map((l: any) =>
        l.matureInSec > 0 ? { ...l, matureInSec: l.matureInSec - 1 } : l,
      )
    }
  }
}, 1000)

// 在线证据直连通道（2026-09-26）：statusStore 的独立订阅在日志展示筛选
// 之前同步分发——Dashboard 关闭实时日志不再连坐好友在线点亮（短在线尤其
// 不漏）。同步逐条分发，不丢同批多好友事件；下面的 logs watch 保留兜底
// （applyOnlineEvidenceLog 幂等，不产生重复请求）。
const unsubscribeOnlineEvidence = statusStore.onOnlineEvidence((entry: any) => {
  if (currentAccount.value?.running)
    friendStore.applyOnlineEvidenceLog(entry)
})
onBeforeUnmount(() => {
  unsubscribeOnlineEvidence()
})

// 实时在线桥（兜底）：后端 log:new 的 friend_activity_evidence（已证实在线源）立即点亮
// 好友在线标记，不等 30 秒快照。日志实时关闭时走上面的直连通道。
let processedLogs: any[] | null = null
let processedLogCount = 0
// 观察数组身份 + 长度 + 末条：日志达 1000 条上限后 push+slice 替换数组长度不变，
// 仅凭 length 的 watcher 会失效；末条/身份任一变化都能触发消费。
watch(() => [statusStore.logs, statusStore.logs.length, statusStore.logs[statusStore.logs.length - 1]] as const, () => {
  const list = statusStore.logs
  if (list !== processedLogs) {
    // 快照整体替换（logs:snapshot / push 后 slice 换数组）：从零重扫，过期证据会被时间窗拒绝
    processedLogs = list
    processedLogCount = 0
  }
  else if (processedLogCount >= list.length) {
    // 同数组等长追加（上限后原地写入）：无从定位新条目，全量重扫；重复证据幂等
    processedLogCount = 0
  }
  if (!currentAccount.value?.running) {
    // 账号未运行：不处理但推进指针，避免恢复运行后补处理积压日志
    processedLogCount = list.length
    return
  }
  for (; processedLogCount < list.length; processedLogCount++)
    friendStore.applyOnlineEvidenceLog(list[processedLogCount])
})

// 后台巡查/重点巡田可能在用户不展开好友卡片时读到新的地块墙钟；
// 重新取本地好友快照即可刷新显示，不会额外请求腾讯好友接口。
useIntervalFn(() => {
  if (currentAccountId.value && currentAccount.value?.running)
    friendStore.fetchFriends(currentAccountId.value)
}, 30_000)

watch(currentAccountId, (newId, oldId) => {
  friendToDelete.value = null
  expandedFriends.value.clear()
  currentPage.value = 1
  filterNow.value = Date.now()
  if (oldId !== undefined && newId !== oldId) {
    friendStore.clearFriendData()
    statusStore.clearAccountScopedData()
  }
  focusFilter.value = 'all'
}, { immediate: true, flush: 'sync' })

// 切换账号时 id 与账号对象可能在同一轮更新，只为最终选中的账号读取一次。
watch([() => currentAccount.value?.id, () => currentAccount.value?.running], ([id, running]) => {
  if (id && String(id) === String(currentAccountId.value))
    loadData(String(id), !!running)
}, { immediate: true })

function requestFriendDeletion(friend: { gid: unknown, name?: string }) {
  const accountId = currentAccountId.value
  const gid = Number(friend.gid)
  if (!accountId || friendDeletionDisabled.value || !Number.isSafeInteger(gid) || gid <= 0)
    return
  friendToDelete.value = { accountId, gid, name: friend.name?.trim() || `GID ${gid}` }
}

function closeFriendDeletion() {
  if (!deletingFriend.value)
    friendToDelete.value = null
}

async function confirmFriendDeletion() {
  const target = friendToDelete.value
  if (!target || target.accountId !== currentAccountId.value || deletingFriend.value)
    return
  if (friendDeletionDisabled.value) {
    toast.error('请先连接当前农场账号')
    friendToDelete.value = null
    return
  }

  try {
    if (await friendStore.deleteFriend(target.accountId, target.gid) && friendToDelete.value === target) {
      expandedFriends.value.delete(String(target.gid))
      toast.success(`已删除好友 ${target.name}`)
    }
  }
  catch (error: any) {
    if (friendToDelete.value === target) {
      const reason = error?.response?.data?.error || (error?.name === 'Error' ? error.message : '')
      toast.error(reason && reason !== 'API Timeout' ? reason : '删除结果未确认，请刷新好友列表核对')
    }
  }
  finally {
    if (friendToDelete.value === target)
      friendToDelete.value = null
  }
}

async function handleRefreshFriends() {
  if (!currentAccountId.value)
    return
  try {
    await api.post('/api/friends/clear-cache', {}, {
      headers: { 'x-account-id': currentAccountId.value },
    })
  }
  catch {
    // ignore
  }
  await friendStore.fetchFriends(currentAccountId.value, true)
}

async function handleFetchDogInfo() {
  if (!currentAccountId.value)
    return
  if (friends.value.length === 0) {
    toast.error('好友列表为空，请先刷新好友列表')
    return
  }
  toast.info('开始获取好友狗信息，请耐心等待，处理中请勿频繁访问好友界面...')
  const result = await friendStore.fetchFriendsDogInfo(currentAccountId.value)
  if (result.ok) {
    const guardText = Number.isFinite(result.guardDogCount)
      ? `，护主犬 ${result.guardDogCount} 个`
      : ''
    toast.success(`获取完成${guardText}，无狗 ${result.failCount || 0} 个，黑名单 ${result.blacklistCount || 0} 个`)
  }
  else {
    toast.error(result.error || '正在获取狗信息，好友多请耐心等待几分钟')
  }
}

function toggleFriend(friendId: string) {
  if (expandedFriends.value.has(friendId)) {
    expandedFriends.value.delete(friendId)
  }
  else {
    expandedFriends.value.clear()
    expandedFriends.value.add(friendId)
    if (currentAccountId.value && currentAccount.value?.running) {
      friendStore.fetchFriendLands(currentAccountId.value, friendId)
    }
  }
}

async function handleOp(friendId: string, type: string, e: Event) {
  e.stopPropagation()
  if (!currentAccountId.value)
    return

  const opNames: Record<string, string> = {
    steal: '偷取',
    water: '浇水',
    weed: '除草',
    bug: '除虫',
    bad: '捣乱',
  }

  if (type === 'bad') {
    confirmAction('确定对好友执行捣乱操作吗?', async () => {
      toast.info('已在捣乱中，间隔较长，请稍后返回好友土地查看')
      friendStore.operate(currentAccountId.value!, friendId, type)
      return { ok: true }
    })
  }
  else {
    confirmAction(`确定对好友执行${opNames[type] || type}操作吗?`, async () => {
      const result = await friendStore.operate(currentAccountId.value!, friendId, type)
      if (result?.ok) {
        toast.success(result.message || `${opNames[type] || type}完成`)
      }
      else {
        toast.error(result?.message || `${opNames[type] || type}失败`)
      }
      return result
    })
  }
}

async function handleToggleBlacklist(friend: any, e: Event) {
  e.stopPropagation()
  if (!currentAccountId.value)
    return
  await friendStore.toggleBlacklist(currentAccountId.value, Number(friend.gid))
}

async function handleToggleWatchlist(friend: any, e: Event) {
  e.stopPropagation()
  if (!currentAccountId.value)
    return
  await friendStore.toggleWatchlist(currentAccountId.value, Number(friend.gid))
}

async function handleToggleAutoBad(friend: any, e: Event) {
  e.stopPropagation()
  if (!currentAccountId.value)
    return
  const result = await friendStore.toggleAutoBad(currentAccountId.value, Number(friend.gid))
  if (!result?.ok && !result?.stale)
    toast.error(result?.error || '设置失败')
}

function getFriendStatusText(friend: any) {
  const p = friend.plant || {}
  const info = []
  if (p.stealNum)
    info.push(`偷${p.stealNum}`)
  if (p.dryNum)
    info.push(`水${p.dryNum}`)
  if (p.weedNum)
    info.push(`草${p.weedNum}`)
  if (p.insectNum)
    info.push(`虫${p.insectNum}`)
  return info.length ? info.join(' ') : '无操作'
}

function getFriendStatusHint(friend: any) {
  if (!friend?.plant)
    return '当前摘要没有成熟时刻，后台会按低频节奏重新发现；进入好友详情后可读取精确地块时间。'
  const plant = friend?.plant || {}
  if (Number(plant.stealNum || 0) > 0)
    return `当前可偷 ${plant.stealNum} 块地，适合优先展开查看。`
  const elapsed = Math.max(0, Math.floor((filterNow.value - (friend.plantReceivedAt || filterNow.value)) / 1000))
  const remaining = Number(plant.matureInSec || 0) - elapsed
  if (remaining > 0) {
    const minutes = Math.max(1, Math.ceil(remaining / 60))
    return plant.timeSource === 'lands'
      ? `已读取地块成熟时刻，约 ${minutes} 分钟后可偷。`
      : `已知摘要成熟时刻，约 ${minutes} 分钟后可偷。`
  }
  if (plant.timeSource === 'unknown')
    return '当前摘要没有成熟时刻，后台会按低频节奏重新发现；进入好友详情后可读取精确地块时间。'
  if (Number(plant.dryNum || 0) > 0 || Number(plant.weedNum || 0) > 0 || Number(plant.insectNum || 0) > 0)
    return '当前有可帮忙状态，可展开查看浇水、除草和除虫详情。'
  return '当前没有明显的手动互动提示，可先作为普通好友资料查看。'
}

function getFriendLevel(friend: any) {
  const level = Number.parseInt(String(friend?.level ?? ''), 10)
  if (!Number.isFinite(level) || level <= 0)
    return 0
  return level
}

function getFriendGold(friend: any) {
  const gold = Number.parseInt(String(friend?.gold ?? ''), 10)
  if (!Number.isFinite(gold) || gold < 0)
    return 0
  return gold
}

function formatFriendGold(value: unknown) {
  const gold = Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(gold) || gold < 0)
    return '0'
  return formatGoldAmount(gold)
}

function getFriendAvatar(friend: any) {
  const direct = String(friend?.avatarUrl || friend?.avatar_url || '').trim()
  if (direct)
    return direct
  const uin = String(friend?.uin || '').trim()
  if (uin)
    return `https://q1.qlogo.cn/g?b=qq&nk=${uin}&s=100`
  return ''
}

function getFriendAvatarKey(friend: any) {
  const key = String(friend?.gid || friend?.uin || '').trim()
  return key || String(friend?.name || '').trim()
}

function canShowFriendAvatar(friend: any) {
  const key = getFriendAvatarKey(friend)
  if (!key)
    return false
  return !!getFriendAvatar(friend) && !avatarErrorKeys.value.has(key)
}

function handleFriendAvatarError(friend: any) {
  const key = getFriendAvatarKey(friend)
  if (!key)
    return
  avatarErrorKeys.value.add(key)
}

async function handleRemoveFromBlacklist(gid: number) {
  if (!currentAccountId.value)
    return
  await friendStore.toggleBlacklist(currentAccountId.value, gid)
}

async function refreshInteractRecords() {
  if (!currentAccountId.value)
    return
  await friendStore.fetchInteractRecords(currentAccountId.value)
}

function getInteractAvatar(record: any) {
  return String(record?.avatarUrl || '').trim()
}

function getInteractAvatarKey(record: any) {
  const key = String(record?.visitorGid || record?.key || record?.nick || '').trim()
  return key ? `interact:${key}` : ''
}

function canShowInteractAvatar(record: any) {
  const key = getInteractAvatarKey(record)
  if (!key)
    return false
  return !!getInteractAvatar(record) && !avatarErrorKeys.value.has(key)
}

function handleInteractAvatarError(record: any) {
  const key = getInteractAvatarKey(record)
  if (!key)
    return
  avatarErrorKeys.value.add(key)
}

function getInteractBadgeClass(actionType: number) {
  if (Number(actionType) === 1)
    return 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
  if (Number(actionType) === 2)
    return 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300'
  if (Number(actionType) === 3)
    return 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300'
  return 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300'
}

function formatInteractTime(timestamp: number) {
  const ts = Number(timestamp) || 0
  if (!ts)
    return '--'

  const date = new Date(ts)
  const now = new Date()
  const diff = now.getTime() - date.getTime()
  const minute = 60 * 1000
  const hour = 60 * minute

  if (diff >= 0 && diff < minute)
    return '刚刚'
  if (diff >= minute && diff < hour)
    return `${Math.floor(diff / minute)} 分钟前`

  const sameDay = now.getFullYear() === date.getFullYear()
    && now.getMonth() === date.getMonth()
    && now.getDate() === date.getDate()

  if (sameDay) {
    return `今天 ${date.toLocaleTimeString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })}`
  }

  if (now.getFullYear() === date.getFullYear()) {
    return `${date.getMonth() + 1}-${date.getDate()} ${date.toLocaleTimeString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })}`
  }

  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

function normalizeKnownFriendGidSyncCooldownSec(value: number) {
  const v = Number.parseInt(String(value || ''), 10)
  if (!Number.isFinite(v) || v <= 0)
    return 600
  return Math.max(30, Math.min(86400, v))
}

function normalizeFriendsListCacheTtlSec(value: number) {
  const v = Number.parseInt(String(value || ''), 10)
  if (!Number.isFinite(v) || v <= 0)
    return 60
  return Math.max(10, Math.min(86400, v))
}

async function handleRemoveKnownFriendGid(friend: any, e: Event) {
  e.stopPropagation()
  if (!currentAccountId.value)
    return
  const gid = Number(friend?.gid) || 0
  const name = String(friend?.name || `GID ${gid}`).trim()
  confirmAction(
    `确定将 ${name} 移出同步列表吗？后续如果最近访客再次命中，这个 GID 仍可被自动同步回来。`,
    async () => {
      await friendStore.removeKnownFriendGid(currentAccountId.value!, gid)
      await refreshFriendsAfterKnownGidChange()
      toast.success(`已移出同步列表: ${name}`)
    },
  )
}

async function refreshFriendsAfterKnownGidChange() {
  if (!currentAccountId.value)
    return
  await friendStore.fetchFriends(currentAccountId.value, true)
}

async function handleSaveKnownFriendSettings() {
  if (!currentAccountId.value)
    return
  const cooldownSec = normalizeKnownFriendGidSyncCooldownSec(localKnownFriendGidSyncCooldownSec.value)
  const cacheTtlSec = normalizeFriendsListCacheTtlSec(localFriendsListCacheTtlSec.value)
  await friendStore.saveKnownFriendSettings(currentAccountId.value, {
    knownFriendGidSyncCooldownSec: cooldownSec,
    friendsListCacheTtlSec: cacheTtlSec,
  })
  toast.success('设置已保存')
}

async function handleRefreshKnownFriendSettings() {
  if (!currentAccountId.value)
    return
  await friendStore.fetchKnownFriendSettings(currentAccountId.value)
}

watch(knownFriendGidSyncCooldownSec, (val) => {
  localKnownFriendGidSyncCooldownSec.value = val
}, { immediate: true })

watch(friendsListCacheTtlSec, (val) => {
  localFriendsListCacheTtlSec.value = val
}, { immediate: true })

function parseBatchGids(input: string): number[] {
  const text = String(input || '').trim()
  if (!text)
    return []
  const gids: number[] = []
  const parts = text.split(GID_BATCH_SEPARATOR_RE).map(s => s.trim()).filter(Boolean)
  for (const part of parts) {
    const num = Number.parseInt(part, 10)
    if (Number.isFinite(num) && num > 0 && !gids.includes(num)) {
      gids.push(num)
    }
  }
  return gids
}

async function handleBatchAddKnownFriendGids() {
  if (!currentAccountId.value)
    return
  const gids = parseBatchGids(batchGidInput.value)
  if (gids.length === 0) {
    toast.error('请输入有效的 GID 列表')
    return
  }
  const result = await friendStore.batchAddKnownFriendGids(currentAccountId.value, gids)
  if (result.ok) {
    batchGidInput.value = ''
    showBatchAddGidModal.value = false
    await refreshFriendsAfterKnownGidChange()
    toast.success(`已批量添加 ${result.addedCount} 个 GID`)
  }
}
</script>

<template>
  <div class="friends-page">
    <FriendsPageHeader
      v-model:search-keyword="searchKeyword"
      :active-tab="activeTab"
      :friends-count="friends.length"
      :filtered-friends-count="filteredFriends.length"
      :blacklist-count="blacklist.length"
      :interact-records-count="interactRecords.length"
      :filtered-interact-records-count="filteredInteractRecords.length"
    />

    <FriendsTabs
      v-model:active-tab="activeTab"
      :tabs="TABS"
      :blacklist-count="blacklist.length"
    />

    <FriendItems
      v-if="activeTab === 'friends' && currentAccountId && !currentAccountDisconnected"
      :key="String(currentAccountId)" :account-id="String(currentAccountId)"
    />

    <div v-if="showInitialLoading" class="flex justify-center py-12">
      <div class="i-svg-spinners-90-ring-with-bg text-4xl text-blue-500" />
    </div>

    <div v-else-if="!currentAccountId" class="flex flex-col items-center justify-center gap-4 rounded-lg bg-white p-12 text-center text-gray-500 shadow dark:bg-gray-800">
      <div class="i-carbon-user-offline text-4xl text-gray-400" />
      <div>
        <div class="text-lg text-gray-700 font-medium dark:text-gray-300">
          未登录账号
        </div>
        <div class="mt-1 text-sm text-gray-400">
          请先添加农场账号
        </div>
      </div>
    </div>

    <div v-else-if="currentAccountDisconnected && !hasAnyFriendData" class="flex flex-col items-center justify-center gap-4 rounded-lg bg-white p-12 text-center text-gray-500 shadow dark:bg-gray-800">
      <div class="i-carbon-connection-signal-off text-4xl text-gray-400" />
      <div>
        <div class="text-lg text-gray-700 font-medium dark:text-gray-300">
          账号未登录
        </div>
        <div class="mt-1 text-sm text-gray-400">
          请先运行账号或检查网络连接
        </div>
      </div>
    </div>

    <template v-else>
      <div v-if="activeTab === 'friends'" class="space-y-3">
        <div v-if="friends.length" class="focus-tabs" role="group" aria-label="按好友摘要筛选">
          <button
            v-for="item in focusFilters" :key="item.key" type="button"
            class="ui-card focus-tab" :aria-pressed="focusFilter === item.key"
            @click="focusFilter = item.key"
          >
            <span class="focus-icon" :class="item.key"><span :class="item.icon" /></span>
            <span>{{ item.label }}</span>
            <strong>{{ groups[item.key].length }}</strong>
          </button>
        </div>
        <FriendsSyncSettings
          v-if="currentAccountId && isQqAccount"
          v-model:known-friend-gid-sync-cooldown-sec="localKnownFriendGidSyncCooldownSec"
          v-model:friends-list-cache-ttl-sec="localFriendsListCacheTtlSec"
          :known-friend-gid-count="knownFriendGidCount"
          :unsynced-gid-count="unsyncedGidCount"
          :loading="knownFriendSettingsLoading"
          :saving="knownFriendSettingsSaving"
          @open-gid-list="openGidListModal"
          @refresh-settings="handleRefreshKnownFriendSettings"
          @save-settings="handleSaveKnownFriendSettings"
          @open-batch-add="showBatchAddGidModal = true"
        />

        <!-- 重点名单管理块（2026-10-07 陈旧名单治理）：配置+暂停镜像本地构建，
             账号停止/好友列表为空时也可加载与操作；暂停只拦普通基线巡田 -->
        <details class="ui-card rounded-2xl px-4 py-3" :open="watchlistManageItems.some(item => item.paused)">
          <summary class="cursor-pointer text-sm">
            <span class="inline-flex flex-wrap items-center gap-2">
              <span class="font-semibold">重点监控管理</span>
              <span class="text-xs text-[var(--muted-text)]">{{ watchlistManageItems.length }} 个目标</span>
              <span
                v-if="watchlistNotifyText"
                class="rounded px-2 py-0.5 text-xs"
                :class="watchlistNotifyText === '已生效'
                  ? 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400'
                  : 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400'"
              >
                {{ watchlistNotifyText }}
              </span>
            </span>
          </summary>

          <div v-if="watchlistManageItems.length === 0" class="mt-3 text-sm text-gray-400">
            暂无重点监控好友；在下方好友列表点"重点"即可添加。
          </div>

          <div v-else class="mt-3 space-y-2">
            <div
              v-for="item in watchlistManageItems"
              :key="item.gid"
              class="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-gray-50 px-3 py-2 dark:bg-gray-700/50"
            >
              <div class="min-w-0 flex flex-wrap items-center gap-2">
                <span class="[overflow-wrap:anywhere] min-w-0 text-sm text-gray-800 font-medium dark:text-gray-200">
                  {{ item.name || `GID:${item.gid}` }}
                </span>
                <span
                  v-if="item.paused"
                  class="rounded bg-amber-100 px-1.5 py-0.5 text-xs text-amber-700 dark:bg-amber-900/30 dark:text-amber-400"
                >
                  基线巡田已暂停（连续被拒 {{ item.trailingFailures }} 次）
                </span>
              </div>
              <div class="flex items-center gap-2">
                <button
                  v-if="item.paused"
                  class="rounded bg-green-100 px-2.5 py-1 text-xs text-green-700 transition dark:bg-green-900/30 hover:bg-green-200 dark:text-green-400 dark:hover:bg-green-900/50"
                  @click="handleResumeWatchlist(item.gid)"
                >
                  恢复巡田
                </button>
                <button
                  class="rounded bg-red-100 px-2.5 py-1 text-xs text-red-600 transition dark:bg-red-900/30 hover:bg-red-200 dark:text-red-400 dark:hover:bg-red-900/50"
                  @click="handleRemoveWatchlist(item.gid)"
                >
                  移出名单
                </button>
              </div>
            </div>
          </div>

          <p class="mt-3 text-xs text-gray-400">
            好友删除后连续三次进门被拒才会暂停，且只暂停普通基线巡田；在线、活跃、观察窗、成熟到点与手动操作照常，真实进门成功自动恢复。
          </p>
        </details>

        <div v-if="friends.length === 0" class="rounded-lg bg-white p-8 text-center text-gray-500 shadow dark:bg-gray-800">
          <div class="i-carbon-user-multiple mx-auto mb-3 text-4xl text-gray-300" />
          <div class="text-base text-gray-700 font-medium dark:text-gray-200">
            暂无好友数据
          </div>
          <p class="mt-2 text-sm text-gray-400">
            可以先刷新好友列表，或等待最近访客为 QQ 账号补充新的 GID。
          </p>
        </div>

        <template v-else>
          <div class="ui-card flex flex-wrap items-center gap-2 rounded-2xl p-3">
            <button
              v-for="filter in dogFilters"
              :key="filter.key"
              class="min-h-9 rounded-xl px-3 py-1 text-xs transition" :aria-pressed="dogFilter === filter.key"
              :class="dogFilter === filter.key
                ? 'text-white'
                : 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-600'"
              :style="dogFilter === filter.key ? { background: 'var(--theme-gradient)' } : {}"
              @click="dogFilter = filter.key"
            >
              {{ filter.label }}
              <span class="ml-1 opacity-75">
                ({{
                  filter.key === 'guardDog'
                    ? guardDogCount
                    : filter.key === 'noGuardDog'
                      ? noGuardDogCount
                      : friends.length
                }})
              </span>
            </button>
            <label class="max-w-full flex flex-wrap items-center gap-2 text-sm">
              最近登录或在线
              <select :value="loginFilter" :aria-describedby="showLoginTimeHint ? 'friend-login-missing-hint' : undefined" class="max-w-full min-w-0 border border-gray-200 rounded px-2 py-1 dark:border-gray-700 dark:bg-gray-800" @change="setLoginFilter">
                <option value="all">全部</option>
                <option value="inactive">超过指定天数未见在线</option>
                <option value="unknown">暂无登录或在线时间</option>
              </select>
            </label>
            <label v-if="loginFilter === 'inactive'" class="flex items-center gap-2 text-sm">
              天数
              <input
                :value="inactiveDays"
                type="number" min="1" :max="MAX_INACTIVE_DAYS" step="1"
                :aria-invalid="!validInactiveDays"
                class="w-24 border border-gray-200 rounded px-2 py-1 dark:border-gray-700 dark:bg-gray-800"
                @input="setInactiveDays"
              >
            </label>
            <p v-if="loginFilter === 'inactive' && !validInactiveDays" role="status" class="text-sm text-red-600 dark:text-red-400">
              请输入 1 至 {{ MAX_INACTIVE_DAYS }} 的整数。
            </p>
            <div class="flex-1" />
            <button
              class="rounded bg-gray-100 px-3 py-1.5 text-sm text-gray-600 transition dark:bg-gray-700 hover:bg-gray-200 dark:text-gray-300 disabled:opacity-50 dark:hover:bg-gray-600"
              :disabled="loading"
              @click="handleRefreshFriends"
            >
              <div v-if="loading" class="i-svg-spinners-90-ring-with-bg mr-1 inline-block align-text-bottom" />
              刷新列表
            </button>
            <button
              class="rounded bg-blue-100 px-3 py-1.5 text-sm text-blue-700 transition dark:bg-blue-900/30 hover:bg-blue-200 dark:text-blue-400 disabled:opacity-50 dark:hover:bg-blue-900/50"
              :disabled="dogInfoLoading || friends.length === 0"
              @click="handleFetchDogInfo"
            >
              <div v-if="dogInfoLoading" class="i-svg-spinners-90-ring-with-bg mr-1 inline-block align-text-bottom" />
              获取狗信息
            </button>
            <p v-if="showLoginTimeHint" id="friend-login-missing-hint" class="w-full text-sm text-gray-600 dark:text-gray-300">
              {{ loginFilter === 'inactive'
                ? '好友名单暂无可用的登录或在线时间，暂时无法按天数筛选。'
                : '这些好友暂无登录或在线记录，按天数筛选时会跳过。' }}
            </p>
          </div>

          <div v-if="!filteredFriends.length" class="ui-card rounded-2xl px-3 py-7 text-center text-sm" role="status">
            当前筛选没有匹配的好友
            <button type="button" class="ml-2 min-h-9 text-[var(--theme-primary)] font-medium underline" @click="resetFilters">
              清除筛选
            </button>
          </div>

          <FriendsFriendList
            v-model:current-page="currentPage"
            :friends="paginatedFriends"
            :total-friends="filteredFriends.length"
            :total-pages="totalPages"
            :page-size="pageSize"
            :blacklist-gid-set="blacklistGidSet"
            :watchlist-gid-set="watchlistGidSet"
            :auto-bad-gid-set="autoBadGidSet"
            :auto-bad-target="autoBadTarget"
            :known-friend-gid-set="knownFriendGidSet"
            :delete-disabled="friendDeletionDisabled"
            :expanded-friends="expandedFriends"
            :friend-lands="friendLands"
            :friend-lands-loading="friendLandsLoading"
            :is-qq-account="isQqAccount"
            :can-show-friend-avatar="canShowFriendAvatar"
            :get-friend-avatar="getFriendAvatar"
            :get-friend-level="getFriendLevel"
            :get-friend-gold="getFriendGold"
            :format-friend-gold="formatFriendGold"
            :get-friend-status-text="getFriendStatusText"
            :get-friend-status-hint="getFriendStatusHint"
            @toggle-friend="toggleFriend"
            @operate="handleOp"
            @toggle-blacklist="handleToggleBlacklist"
            @toggle-watchlist="handleToggleWatchlist"
            @toggle-auto-bad="handleToggleAutoBad"
            @remove-known-friend-gid="handleRemoveKnownFriendGid"
            @delete-friend="requestFriendDeletion"
            @friend-avatar-error="handleFriendAvatarError"
          />
        </template>
      </div>

      <div v-else-if="activeTab === 'blacklist'" class="space-y-4">
        <div class="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          <div class="rounded-2xl bg-white px-4 py-3 shadow dark:bg-gray-800">
            <div class="text-xs text-gray-500 dark:text-gray-400">
              黑名单数量
            </div>
            <div class="mt-1 text-lg font-semibold">
              {{ blacklist.length }}
            </div>
          </div>
          <div class="rounded-2xl bg-white px-4 py-3 shadow dark:bg-gray-800">
            <div class="text-xs text-gray-500 dark:text-gray-400">
              好友总数
            </div>
            <div class="mt-1 text-lg font-semibold">
              {{ friends.length }}
            </div>
          </div>
          <div class="rounded-2xl bg-white px-4 py-3 shadow dark:bg-gray-800">
            <div class="text-xs text-gray-500 dark:text-gray-400">
              说明
            </div>
            <div class="mt-1 text-sm text-gray-700 font-medium dark:text-gray-200">
              自动偷菜与帮助会跳过这些好友
            </div>
          </div>
        </div>

        <div class="rounded-lg bg-white p-4 shadow dark:bg-gray-800">
          <p class="text-sm text-gray-500 dark:text-gray-400">
            加入黑名单的好友在自动偷菜和帮助时会被跳过。
          </p>
        </div>

        <div v-if="blacklist.length === 0" class="rounded-lg bg-white p-8 text-center text-gray-500 shadow dark:bg-gray-800">
          <div class="i-carbon-list-blocked mx-auto mb-3 text-4xl text-gray-300" />
          <div class="text-base text-gray-700 font-medium dark:text-gray-200">
            暂无黑名单好友
          </div>
          <p class="mt-2 text-sm text-gray-400">
            被加入黑名单的好友会在自动偷菜和帮助时被跳过，只有明确不想互动的对象才建议放进来。
          </p>
        </div>

        <div v-else class="space-y-2">
          <div
            v-for="item in blacklist"
            :key="item.gid"
            class="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-white p-4 shadow dark:bg-gray-800"
          >
            <div class="min-w-0 flex flex-auto items-start gap-3">
              <div class="h-10 w-10 flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-gray-200 ring-1 ring-gray-100 dark:bg-gray-600 dark:ring-gray-700">
                <img
                  v-if="item.avatarUrl"
                  :src="item.avatarUrl"
                  class="h-full w-full object-cover"
                  loading="lazy"
                  @error="($event.target as HTMLImageElement).style.display = 'none'"
                >
                <div v-else class="i-carbon-user text-gray-400" />
              </div>
              <div class="[overflow-wrap:anywhere] min-w-0">
                <span class="font-medium">{{ item.name || `GID:${item.gid}` }}</span>
                <span class="ml-2 text-sm text-gray-400">({{ item.gid }})</span>
              </div>
            </div>
            <button
              class="min-h-11 shrink-0 whitespace-nowrap rounded bg-red-100 px-3 py-1.5 text-sm text-red-600 dark:bg-red-900/30 hover:bg-red-200 dark:text-red-400 dark:hover:bg-red-900/50"
              @click="handleRemoveFromBlacklist(item.gid)"
            >
              移出黑名单
            </button>
          </div>
        </div>
      </div>

      <div v-else-if="activeTab === 'visitors'" class="space-y-4">
        <div class="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <div class="rounded-2xl bg-white px-4 py-3 shadow dark:bg-gray-800">
            <div class="text-xs text-gray-500 dark:text-gray-400">
              访客总数
            </div>
            <div class="mt-1 text-lg font-semibold">
              {{ interactRecords.length }}
            </div>
          </div>
          <div class="rounded-2xl bg-white px-4 py-3 shadow dark:bg-gray-800">
            <div class="text-xs text-gray-500 dark:text-gray-400">
              偷菜记录
            </div>
            <div class="mt-1 text-lg font-semibold">
              {{ interactRecords.filter(record => Number(record?.actionType) === 1).length }}
            </div>
          </div>
          <div class="rounded-2xl bg-white px-4 py-3 shadow dark:bg-gray-800">
            <div class="text-xs text-gray-500 dark:text-gray-400">
              帮忙记录
            </div>
            <div class="mt-1 text-lg font-semibold">
              {{ interactRecords.filter(record => Number(record?.actionType) === 2).length }}
            </div>
          </div>
          <div class="rounded-2xl bg-white px-4 py-3 shadow dark:bg-gray-800">
            <div class="text-xs text-gray-500 dark:text-gray-400">
              捣乱记录
            </div>
            <div class="mt-1 text-lg font-semibold">
              {{ interactRecords.filter(record => Number(record?.actionType) === 3).length }}
            </div>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <button
            v-for="item in interactFilters"
            :key="item.key"
            class="min-h-9 rounded-xl px-3 py-1 text-xs transition" :aria-pressed="interactFilter === item.key"
            :class="interactFilter === item.key
              ? 'text-white'
              : 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-600'"
            :style="interactFilter === item.key ? { background: 'var(--theme-gradient)' } : {}"
            @click="interactFilter = item.key"
          >
            {{ item.label }}
          </button>
          <button
            class="rounded bg-gray-100 px-3 py-1.5 text-xs text-gray-600 transition disabled:cursor-not-allowed dark:bg-gray-700 hover:bg-gray-200 dark:text-gray-300 disabled:opacity-60 dark:hover:bg-gray-600"
            :disabled="interactLoading"
            @click="refreshInteractRecords"
          >
            {{ interactLoading ? '刷新中...' : '刷新' }}
          </button>
          <div class="text-xs text-gray-400">
            仅展示最近 50 条访客记录
          </div>
        </div>

        <div v-if="!!interactError" class="rounded-lg bg-red-50 px-4 py-6 text-center text-sm text-red-600 dark:bg-red-900/20 dark:text-red-300">
          {{ interactError }}
        </div>

        <div v-else-if="visibleInteractRecords.length === 0" class="rounded-lg bg-white p-8 text-center text-gray-500 shadow dark:bg-gray-800">
          <div class="i-carbon-user-activity mx-auto mb-3 text-4xl text-gray-300" />
          <div class="text-base text-gray-700 font-medium dark:text-gray-200">
            暂无访客记录
          </div>
          <p class="mt-2 text-sm text-gray-400">
            有新访客后会同步展示在这里，QQ 账号也会用它补充已知 GID；如果这里长期为空，好友同步也会相对受限。
          </p>
        </div>

        <div v-else class="space-y-3">
          <div
            v-for="record in visibleInteractRecords"
            :key="record.key"
            class="flex items-start gap-3 rounded-lg bg-white p-4 shadow dark:bg-gray-800"
          >
            <div class="h-12 w-12 flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-gray-200 ring-1 ring-gray-100 dark:bg-gray-700 dark:ring-gray-600">
              <img
                v-if="canShowInteractAvatar(record)"
                :src="getInteractAvatar(record)"
                class="h-full w-full object-cover"
                loading="lazy"
                @error="handleInteractAvatarError(record)"
              >
              <div v-else class="i-carbon-user-avatar text-xl text-gray-400" />
            </div>
            <div class="min-w-0 flex-1">
              <div class="mb-1 flex flex-wrap items-center gap-2">
                <span class="max-w-full truncate text-base text-gray-800 font-medium dark:text-gray-100">
                  {{ record.nick || `GID:${record.visitorGid}` }}
                </span>
                <span
                  class="rounded-full px-2 py-0.5 text-xs font-medium"
                  :class="getInteractBadgeClass(record.actionType)"
                >
                  {{ record.actionLabel }}
                </span>
                <span v-if="record.level" class="rounded bg-gray-100 px-2 py-0.5 text-xs text-gray-500 dark:bg-gray-700 dark:text-gray-300">
                  Lv.{{ record.level }}
                </span>
                <span v-if="record.visitorGid" class="text-xs text-gray-400">
                  GID {{ record.visitorGid }}
                </span>
              </div>
              <div class="text-sm text-gray-600 dark:text-gray-300">
                {{ record.actionDetail || record.actionLabel }}
              </div>
            </div>
            <div class="shrink-0 text-right text-xs text-gray-400">
              {{ formatInteractTime(record.serverTimeMs) }}
            </div>
          </div>

          <div v-if="filteredInteractRecords.length > visibleInteractRecords.length" class="text-center text-xs text-gray-400">
            仅展示最近 {{ visibleInteractRecords.length }} 条
          </div>
        </div>
      </div>
    </template>

    <ConfirmModal
      :show="showConfirm"
      :loading="confirmLoading"
      title="确认操作"
      :message="confirmMessage"
      @confirm="onConfirm"
      @close="!confirmLoading && (showConfirm = false)"
      @cancel="!confirmLoading && (showConfirm = false)"
    />

    <Teleport to="body">
      <ConfirmModal
        :show="!!friendToDelete"
        :loading="deletingFriend"
        title="删除农场好友"
        type="danger"
        :message="friendToDelete ? `确定删除 ${friendToDelete.name}（GID ${friendToDelete.gid}）吗？删除后将解除农场好友关系。` : ''"
        confirm-text="确认删除"
        @confirm="confirmFriendDeletion"
        @close="closeFriendDeletion"
        @cancel="closeFriendDeletion"
      />
    </Teleport>

    <Teleport to="body">
      <div
        v-if="showBatchAddGidModal"
        class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
        @click.self="showBatchAddGidModal = false"
      >
        <div class="max-w-lg w-full rounded-lg bg-white p-6 shadow-xl dark:bg-gray-800">
          <h3 class="mb-4 text-lg text-gray-800 font-semibold dark:text-gray-100">
            批量新增 GID
          </h3>
          <p class="mb-3 text-sm text-gray-500 dark:text-gray-400">
            支持一行一个或用逗号/空格分隔，自动去重
          </p>
          <textarea
            v-model="batchGidInput"
            rows="8"
            placeholder="每行一个 GID，或用逗号、空格分隔&#10;例如：&#10;12345678&#10;87654321&#10;或&#10;12345678, 87654321, 11111111"
            class="mb-4 w-full border border-gray-300 rounded-lg bg-white p-3 text-sm dark:border-gray-600 focus:border-blue-500 dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-1 focus:ring-blue-500"
          />
          <div class="flex justify-end gap-3">
            <button
              class="border border-gray-300 rounded-lg bg-white px-4 py-2 text-sm text-gray-700 transition dark:border-gray-600 dark:bg-gray-700 hover:bg-gray-50 dark:text-gray-300 dark:hover:bg-gray-600"
              @click="showBatchAddGidModal = false"
            >
              取消
            </button>
            <button
              class="rounded-lg px-4 py-2 text-sm text-white transition disabled:opacity-50"
              :disabled="knownFriendSettingsSaving || !batchGidInput.trim()"
              :style="{ background: 'var(--theme-gradient)' }"
              @click="handleBatchAddKnownFriendGids"
            >
              <div v-if="knownFriendSettingsSaving" class="i-svg-spinners-90-ring-with-bg mr-1 inline-block align-text-bottom" />
              确认添加
            </button>
          </div>
        </div>
      </div>

      <div
        v-if="showGidListModal"
        class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
        @click.self="showGidListModal = false"
      >
        <div class="max-h-[80vh] max-w-2xl w-full flex flex-col rounded-lg bg-white shadow-xl dark:bg-gray-800">
          <div class="flex shrink-0 items-center justify-between border-b border-gray-200 p-4 dark:border-gray-700">
            <div>
              <h3 class="text-lg text-gray-800 font-semibold dark:text-gray-100">
                已导入的 GID 列表
              </h3>
              <p class="mt-1 text-sm text-gray-500 dark:text-gray-400">
                共 {{ knownFriendGidCount }} 个 GID，
                <span class="text-yellow-600 dark:text-yellow-400">已同步 {{ syncedGidCount }} 个</span>，
                <span class="text-red-600 dark:text-red-400">未同步 {{ unsyncedGidCount }} 个</span>
              </p>
            </div>
            <button
              class="rounded-lg p-2 text-gray-400 transition hover:bg-gray-100 dark:hover:bg-gray-700"
              @click="showGidListModal = false"
            >
              <div class="i-carbon-close text-xl" />
            </button>
          </div>

          <div class="shrink-0 border-b border-gray-200 p-4 dark:border-gray-700">
            <div class="flex gap-2">
              <input
                v-model="gidSearchKeyword"
                type="text"
                placeholder="搜索 GID..."
                class="flex-1 border border-gray-300 rounded-lg bg-white px-3 py-2 text-sm dark:border-gray-600 focus:border-blue-500 dark:bg-gray-700 dark:text-white focus:outline-none focus:ring-1 focus:ring-blue-500"
              >
              <button
                class="shrink-0 rounded-lg bg-red-100 px-3 py-2 text-sm text-red-700 transition dark:bg-red-900/30 hover:bg-red-200 dark:text-red-400 disabled:opacity-50 dark:hover:bg-red-900/50"
                :disabled="knownFriendSettingsSaving || unsyncedGidCount === 0"
                @click="handleRemoveUnsyncedGids"
              >
                <div v-if="knownFriendSettingsSaving" class="i-svg-spinners-90-ring-with-bg mr-1 inline-block align-text-bottom" />
                删除未同步 ({{ unsyncedGidCount }})
              </button>
            </div>
          </div>

          <div class="flex-1 overflow-y-auto p-4">
            <div v-if="filteredKnownFriendGids.length === 0" class="py-8 text-center text-gray-500 dark:text-gray-400">
              暂无数据
            </div>
            <div v-else class="grid gap-2 lg:grid-cols-3 sm:grid-cols-2">
              <div
                v-for="item in filteredKnownFriendGids"
                :key="item.gid"
                class="flex items-center justify-between border rounded-lg p-2 transition"
                :class="[
                  item.synced
                    ? 'border-yellow-300 bg-yellow-50 dark:border-yellow-700/50 dark:bg-yellow-900/20'
                    : 'border-red-300 bg-red-50 dark:border-red-700/50 dark:bg-red-900/20',
                ]"
              >
                <div class="flex items-center gap-2">
                  <span
                    class="text-sm font-mono"
                    :class="item.synced ? 'text-yellow-700 dark:text-yellow-400' : 'text-red-700 dark:text-red-400'"
                  >
                    {{ item.gid }}
                  </span>
                  <span
                    v-if="item.synced"
                    class="rounded bg-yellow-200 px-1 py-0.5 text-xs text-yellow-700 dark:bg-yellow-800/50 dark:text-yellow-300"
                  >
                    已同步
                  </span>
                  <span
                    v-else
                    class="rounded bg-red-200 px-1 py-0.5 text-xs text-red-700 dark:bg-red-800/50 dark:text-red-300"
                  >
                    未同步
                  </span>
                </div>
                <button
                  class="rounded p-1 text-gray-400 transition hover:bg-gray-200 hover:text-red-500 dark:hover:bg-gray-700"
                  :disabled="knownFriendSettingsSaving"
                  @click="handleRemoveGidFromList(item.gid)"
                >
                  <div class="i-carbon-trash-can text-sm" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.friends-page {
  container: friends / inline-size;
}
.focus-tabs {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 0.75rem;
}
.focus-tab {
  display: flex;
  align-items: center;
  gap: 0.72rem;
  min-width: 0;
  padding: 1.15rem;
  border-radius: 1rem;
  color: var(--muted-text);
  font-size: 0.87rem;
}
.focus-tab:hover {
  border-color: var(--surface-border-strong);
}
.focus-tab[aria-pressed='true'] {
  color: var(--theme-primary);
  border-color: var(--theme-primary);
  box-shadow: inset 0 0 0 1px var(--theme-primary);
}
.focus-tab strong {
  color: var(--theme-text);
  font-size: 1.32rem;
  font-variant-numeric: tabular-nums;
  margin-left: auto;
}
.focus-icon {
  display: grid;
  place-items: center;
  width: 2.5rem;
  height: 2.5rem;
  border-radius: 0.85rem;
  background: var(--surface-3);
  font-size: 1.35rem;
}
.focus-icon.all {
  color: var(--theme-primary);
}
.focus-icon.steal {
  color: #178054;
  background: #e0f6eb;
}
.focus-icon.help {
  color: #2269a1;
  background: #e1f2ff;
}
.focus-icon.watch {
  color: #a25c17;
  background: #fff1d1;
}
.dark .focus-icon {
  background: var(--surface-3);
}
.dark .focus-icon.steal {
  color: #6ce4b5;
}
.dark .focus-icon.help {
  color: #8dc9ff;
}
.dark .focus-icon.watch {
  color: #fbd389;
}
@container friends (max-width: 52rem) {
  .focus-tab {
    padding: 0.85rem;
    gap: 0.5rem;
  }
  .focus-icon {
    width: 1.8rem;
    height: 1.8rem;
    font-size: 1.1rem;
  }
}
@container friends (max-width: 42rem) {
  .focus-tabs {
    gap: 0.4rem;
  }
  .focus-tab {
    padding: 0.68rem 0.12rem;
    flex-direction: column;
    gap: 0.35rem;
    font-size: 0.76rem;
  }
  .focus-tab strong {
    margin: 0;
    font-size: 1.1rem;
  }
}
</style>
