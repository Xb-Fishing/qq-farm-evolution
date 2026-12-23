<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue'
import RanchAlbum from '@/components/activity/RanchAlbum.vue'
import RanchAutomationSettings from '@/components/activity/RanchAutomationSettings.vue'
import ConfirmModal from '@/components/ConfirmModal.vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import { useRanchFriendRoster } from '@/composables/useRanchFriendRoster'
import { useRanchStore } from '@/stores/ranch'

const props = defineProps<{ accountId: string }>()
const ranch = useRanchStore()
const quantities = reactive<Record<string, string>>({})
const selectedRanch = reactive<Record<string, string>>({})
let retryTimer: ReturnType<typeof setTimeout> | null = null
let retries = 0
let viewGeneration = 0
let friendSequence = 0
let friendPanelReportGeneration: number | null = null
const roster = useRanchFriendRoster(ranch.readFriend)
const { friends: friendOptions, loaded: friendLoaded, knownOnly: knownFriendsOnly, listing,
  progress, pause, errors: detailErrors, listError } = roster
const friendPanel = ref<HTMLDetailsElement | null>(null)
const selectedFriend = ref('')
const selectedBusy = ref(false)
const friendBusy = computed(() => selectedBusy.value || listing.value)
const friendError = ref('')
const friendState = ref<{ name: string, host: string, stealCount: number, cleanCount: number, cleanHeld?: boolean } | null>(null)
const friendSummary = computed(() => ({
  steal: friendOptions.value.filter(row => row.canSteal).length,
  clean: friendOptions.value.filter(row => row.canHelp).length,
}))
async function readFriend(gid?: string) {
  friendError.value = ''
  if (!gid) return roster.load()
  const attempt = ++friendSequence
  selectedBusy.value = true
  try {
    const snapshot = await ranch.readFriend(gid)
    if (attempt !== friendSequence || snapshot?.host !== gid) return
    friendState.value = snapshot
    const row = friendOptions.value.find(row => row.gid === gid)
    if (row) {
      row.canSteal = snapshot.stealCount > 0
      row.canHelp = snapshot.cleanCount > 0
      row.error = undefined
    }
  }
  catch (cause: any) {
    if (attempt === friendSequence) {
      friendState.value = null
      friendError.value = cause?.response?.data?.error || cause?.message || '好友牧场暂不可用'
    }
  }
  finally {
    if (attempt === friendSequence) selectedBusy.value = false
  }
}
async function onFriendPanelToggle(event: Event) {
  const panel = event.currentTarget as HTMLDetailsElement
  const generation = viewGeneration
  if (!panel.open) {
    roster.stop()
    return
  }
  if (!props.accountId) return
  await roster.load(!roster.hasGaps.value)
  if (!panel.open || generation !== viewGeneration || friendPanelReportGeneration === generation)
    return
  friendPanelReportGeneration = generation
  const stillOpen = () => generation === viewGeneration && panel.open
  try {
    for (let attempt = 0; attempt < 4 && stillOpen(); attempt++) {
      try {
        const completed = await ranch.reportFriendPanel()
        if (completed && stillOpen() && ranch.view === 'tasks'
          && ranch.state?.tasks?.some((task: any) => task.id === '300008' && !task.canClaim && !task.claimed))
          await refresh('tasks')
        return
      }
      catch (cause: any) {
        const code = cause?.response?.data?.code
        if (attempt === 3 || !stillOpen() || !['RANCH_FARM_PRIORITY', 'RANCH_FARM_BUSY', 'RANCH_BUDGET_BUSY', 'RANCH_BUSY', 'RANCH_SCENE_RECOVERING'].includes(code))
          return
        await new Promise(resolve => setTimeout(resolve, 5000))
      }
    }
  }
  finally {
    if (friendPanelReportGeneration === generation)
      friendPanelReportGeneration = null
  }
}
function selectFriend(gid: string) {
  selectedFriend.value = gid
  friendState.value = null
  friendError.value = ''
  if (gid) {
    void readFriend(gid)
  }
  else {
    friendSequence++
    selectedBusy.value = false
  }
}
async function executeQuote() {
  const host = ranch.quote?.intent?.input?.hostGid
  const generation = viewGeneration
  const wasShine = ranch.view === 'shine'
  const confirmed = await ranch.execute()
  if (wasShine && confirmed && generation === viewGeneration && ranch.view === 'shine')
    await refresh('shine')
  if (host && confirmed && generation === viewGeneration && selectedFriend.value === host)
    await readFriend(host)
}
function clearRetry() {
  if (retryTimer)
    clearTimeout(retryTimer)
  retryTimer = null
}
async function refresh(view = ranch.view, shop = ranch.shopId) {
  const generation = viewGeneration
  clearRetry()
  const ok = await ranch.refresh(view, shop)
  if (generation !== viewGeneration)
    return
  if (!ok && ['RANCH_FARM_PRIORITY', 'RANCH_BUDGET_BUSY', 'RANCH_BUSY', 'RANCH_SCENE_RECOVERING'].includes(ranch.errorCode) && retries++ < 12)
    retryTimer = setTimeout(() => { void refresh(view, shop) }, 5000)
  else if (ok)
    retries = 0
  return ok
}
watch(() => props.accountId, (id) => {
  viewGeneration++
  clearRetry()
  retries = 0
  ranch.bind(id)
  if (friendPanel.value)
    friendPanel.value.open = false
  friendSequence++
  roster.reset()
  selectedFriend.value = ''
  friendState.value = null
  selectedBusy.value = false
  friendError.value = ''
  for (const key of Object.keys(quantities)) delete quantities[key]
  for (const key of Object.keys(selectedRanch)) delete selectedRanch[key]
  if (id)
    void refresh('animals')
  if (id)
    void ranch.loadAutomation()
}, { immediate: true, flush: 'sync' })
onBeforeUnmount(() => {
  viewGeneration++
  friendSequence++
  roster.stop()
  clearRetry()
  ranch.cancel()
})
const feedReview = computed(() => ranch.result?.action === 'addGrass' || !!ranch.result?.reconciliation || ranch.result?.feedOperation === true)
const grassNetChange = computed(() => {
  const audit = ranch.result?.reconciliation
  if (audit?.grassNetChange != null) return audit.grassNetChange
  // Older reports stored the change with a debit-positive sign.
  if (audit?.observedGrass == null) return '未能确定'
  const debit = String(audit.observedGrass)
  if (debit === '0') return debit
  return debit.startsWith('-') ? debit.slice(1) : `-${debit}`
})
const cleanReview = computed(() => ranch.result?.action === 'cleanFriend')
const cleanDeferred = computed(() => cleanReview.value && ranch.result?.cleanReview === 'deferred')
const cleanNotAdmitted = computed(() => cleanReview.value && ranch.result?.cleanReview === 'not_admitted')
const eggReview = computed(() => ranch.result?.taskSaleReceipt === true)
const giftReview = computed(() => ranch.result?.action === 'claimMallGift')
const resultHeading = computed(() => {
  const result = ranch.result
  if (!result) return ''
  const terminal: Record<string, string> = { confirmed: '操作已确认', reconciled: '好友货架已自动核验',
    replanned: '已按最新状态恢复巡检', connection_closed: '旧连接已结束，未收到操作回执',
    acknowledged: '已核对结果', not_sent: '操作未发出' }
  if (terminal[result.outcome]) return terminal[result.outcome]
  if (result.stealReview) return '程序正在自动核验好友货架'
  if (cleanDeferred.value) return '清理结果仍未知'
  if (cleanNotAdmitted.value) return '清理确认单待处理'
  if (cleanReview.value && ranch.uncertain) return '程序正在核对清理结果'
  if (feedReview.value && ranch.uncertain) return '程序正在自动核账'
  return '程序正在自动核验'
})
const mallGift = computed(() => ranch.state?.mallGift)
async function refreshForReview() {
  if (cleanReview.value) {
    await ranch.refreshCleanOperation(true)
    return
  }
  const gid = ranch.result?.friendGid
  if (gid) {
    selectedFriend.value = gid
    if (friendPanel.value)
      friendPanel.value.open = true
    await readFriend(gid)
  }
  else {
    await refresh(eggReview.value ? 'tasks' : giftReview.value ? 'mallGift' : ranch.view)
  }
}
const reviewMode = computed(() => {
  if (ranch.result?.stealReview === 'checking' || (giftReview.value && ['unknown', 'pending'].includes(ranch.result?.outcome)))
    return 'receipt'
  if (!ranch.uncertain)
    return false
  if (cleanReview.value)
    return !cleanNotAdmitted.value && 'clean'
  return feedReview.value ? 'feed' : 'receipt'
})
watch([() => props.accountId, () => ranch.result?.id, reviewMode] as const, ([id, operation, mode], _, onCleanup) => {
  if (!id || !operation || !mode)
    return
  let closed = false
  let timer: ReturnType<typeof setTimeout>
  const delays = mode === 'clean' ? [15000, 30000, 60000, 120000, 240000] : [15000, 30000, 60000]
  const schedule = (index: number) => {
    timer = setTimeout(async () => {
      if (closed)
        return
      if (mode === 'clean')
        await ranch.refreshCleanOperation()
      else if (mode === 'receipt' || (mode === 'feed' && index >= delays.length))
        await ranch.refreshAutomaticReceipt()
      else if (!ranch.operating && !ranch.loading && !ranch.quote)
        await ranch.refresh()
      if (!closed && (mode !== 'clean' || index + 1 < delays.length))
        schedule(Math.min(index + 1, delays.length))
    }, delays[index] || 60000)
  }
  schedule(0)
  onCleanup(() => {
    closed = true
    clearTimeout(timer)
  })
})
const facilities = computed(() => ranch.state?.facilities || [])
const facilityCards = ref<HTMLElement[]>([])
const estimatedServerTime = ref(0)
watch(() => [ranch.state, ranch.view] as const, ([snapshot, view], _, onCleanup) => {
  const receivedAt = performance.now()
  const serverTime = Number(snapshot?.serverTime) || 0
  estimatedServerTime.value = serverTime
  if (!serverTime || view !== 'animals')
    return
  const lastDeadline = Math.max(0, ...facilities.value.map((row: any) =>
    row.upgrade?.status === 'in_progress' ? Number(row.upgrade.endTimeMs) || 0 : 0))
  if (lastDeadline <= serverTime)
    return
  const timer = setInterval(() => {
    estimatedServerTime.value = serverTime + performance.now() - receivedAt
    if (estimatedServerTime.value >= lastDeadline)
      clearInterval(timer)
  }, 500)
  onCleanup(() => clearInterval(timer))
}, { immediate: true })
function secondsRemaining(upgrade: any) {
  return Math.max(0, Math.ceil((upgrade.endTimeMs - estimatedServerTime.value) / 1000))
}
function costLabel(cost: any) {
  const balance = ranch.state.currencies.find((row: any) => row.id === cost.id)
  const missing = balance ? BigInt(cost.count) - BigInt(balance.available) : 0n
  return `${cost.name} × ${cost.count}${missing > 0n ? `（还差 ${missing}）` : ''}`
}
function taskFacility(task: any) {
  if (!task.upgradeFacilityModuleType || !task.unlocked || task.claimed || task.canClaim)
    return
  const eligible = facilities.value.filter((row: any) => row.active && row.moduleType === task.upgradeFacilityModuleType)
  if (eligible.some((row: any) => row.level >= task.upgradeFacilityLevel))
    return
  return eligible.sort((a: any, b: any) => b.level - a.level)[0]
}
async function openFacility(task: any) {
  const facilityId = taskFacility(task)?.id
  const generation = viewGeneration
  if (!facilityId || !await refresh('animals'))
    return
  await nextTick()
  if (generation !== viewGeneration || ranch.view !== 'animals')
    return
  const card = facilityCards.value.find(node => node.id === `ranch-facility-${facilityId}`)
  card?.focus({ preventScroll: true })
  card?.scrollIntoView({ block: 'center' })
}
const animals = computed(() => ranch.state?.animals || [])
const cubProgress = computed(() => ranch.state?.shop?.shopId === '5' ? ranch.state.shop.unlocks : null)
const shine = computed(() => ranch.state?.shine)
const displayNow = ref(0)
const partialRetryMs = 60000
const shineSettleMs = 2000
let retriedDisplayFor = ''
const quotaSpent = computed(() => shine.value?.remaining?.pine === 0 && shine.value?.remaining?.coupons === 0)
const displayClock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
function productionTime(at: number) {
  const seconds = Math.ceil((at - displayNow.value) / 1000)
  if (seconds <= 0)
    return '本轮已到时'
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(n => String(n).padStart(2, '0')).join(':')
}
function displayProgress(production: any) {
  return Math.min(100, Math.max(0, 100 * (1 - (production.nextAt - displayNow.value) / production.intervalMs))) + '%'
}
// Count only server observations. One read covers all slots that just changed.
// Defer it while the user is confirming an unrelated action or the tab is hidden.
watch(() => [ranch.state, ranch.view, props.accountId] as const, ([snapshot, view, id], _, onCleanup) => {
  const partial = view === 'shine' && snapshot?.shine?.unlocked
    && (!snapshot.shine.display || snapshot.shine.display.readOnly)
  if (!partial)
    retriedDisplayFor = ''
  if (view !== 'shine' || !id || !Number.isSafeInteger(snapshot?.serverTime))
    return
  const next = snapshot.shine?.nextChange
  const coordinated = Number.isSafeInteger(next?.at) && next.at > snapshot.serverTime
    && Number.isSafeInteger(next.remainingMs) && next.remainingMs >= 0 && next.remainingMs <= 7 * 86400000
  const serverTime = coordinated ? Math.max(snapshot.serverTime, next.at - next.remainingMs) : snapshot.serverTime
  displayNow.value = serverTime
  const deadlines: number[] = (snapshot.shine?.display?.entries || [])
    .map((row: any) => row.production?.nextAt).filter((at: number) => Number.isSafeInteger(at) && at > serverTime)
  // A single foreground retry also covers a depleted lab with an incomplete
  // display. A distant lab reset must not suppress this one retry.
  if (partial && retriedDisplayFor !== id && (!coordinated || next.remainingMs > partialRetryMs + shineSettleMs))
    deadlines.push(serverTime + partialRetryMs)
  if (!deadlines.length)
    return
  const receivedAt = performance.now()
  const first = Math.min(...deadlines)
  let active = true
  // A current server coordinates growth, exhibit production and lab resets.
  // Keep the countdown, but leave the single read to the shared timer below.
  let requested = coordinated && next.at <= first
  let timer: ReturnType<typeof setTimeout>
  function tick() {
    clearTimeout(timer)
    if (!active || ranch.state !== snapshot || ranch.view !== view || props.accountId !== id
      || (typeof document !== 'undefined' && document.hidden))
      return
    displayNow.value = serverTime + performance.now() - receivedAt
    // A hidden tab or an open confirmation can defer the retry past a reset.
    // In that case the shared read below already covers it.
    if (coordinated && displayNow.value >= next.at - shineSettleMs)
      requested = true
    const due = displayNow.value >= first + 1500
    if (due && !requested && !ranch.quote && !ranch.blocked && !ranch.closingQuotes && !ranch.savingAutomation
      && !ranch.error && !selectedBusy.value) {
      requested = true
      if (partial)
        retriedDisplayFor = id
      void ranch.refresh('shine', ranch.shopId, 'boundary')
    }
    if (!requested || displayNow.value < Math.max(...deadlines))
      timer = setTimeout(tick, 1000)
  }
  tick()
  if (typeof document !== 'undefined')
    document.addEventListener?.('visibilitychange', tick)
  onCleanup(() => {
    active = false
    clearTimeout(timer)
    if (typeof document !== 'undefined')
      document.removeEventListener?.('visibilitychange', tick)
  })
}, { immediate: true })
const shineStages: Record<string, string> = { missing: '缺少', cub: '幼崽', raising: '在养', stored: '入库', placed: '展示中' }
const shineCollection = computed(() => shine.value?.collection)
const collectHint = computed(() => {
  const settings = ranch.automation?.policy
  if (!settings?.enabled || !settings.shineResearch || !settings.shineCollectSet)
    return ''
  const progress = shineCollection.value
  if (!progress)
    return '装扮或在养清单不完整，已暂停补齐并保留材料。'
  if (progress.count === progress.rows.length)
    return '四个品种已集齐，自动培育已暂停。'
  const plan = progress.plan
  if (plan && plan.revision === ranch.automation?.revision) {
    const target = shine.value.animals?.find((row: any) => row.animalId === plan.animalId)
    if (target)
      return '优先补齐闪耀' + target.name + '，预计使用 ' + target.price + (target.source === '1008' ? ' 松果' : ' 点券') + ' 和 ' + target.tickets + ' 金券。'
    if (plan.reason === 'shine_budget')
      return '剩余材料或今日额度不足，保留材料，不重复培育已有品种。'
    if (plan.reason === 'shine_quota')
      return '本轮可用培育次数已用完，刷新后自动继续。'
  }
  return '按材料和今日额度补齐缺少的品种，集齐后暂停培育。'
})
const refreshAtBoundary = ref(false)
const lastBoundary = new Map<string, number>()
watch(() => props.accountId, () => lastBoundary.clear(), { flush: 'sync' })
watch(() => [props.accountId, ranch.state, ranch.view, ranch.shopId, ranch.retryBoundary] as const, ([id, state, view, shop, retry], _, onCleanup) => {
  refreshAtBoundary.value = false
  const next = view === 'shine' ? state?.shine?.nextChange : view === 'animals' ? state?.feedChange : null
  const scope = `${view}:${shop}`
  if (!id || !state)
    return
  if (!retry && (!next || !Number.isSafeInteger(state.serverTime) || !Number.isSafeInteger(next.at) || next.at <= state.serverTime
    || !Number.isSafeInteger(next.remainingMs) || next.remainingMs < 0 || next.remainingMs > 7 * 86400000
    || lastBoundary.get(scope) === next.at))
    return
  const generation = viewGeneration
  refreshAtBoundary.value = !retry
  let due = false
  const check = () => {
    if (!due || generation !== viewGeneration || props.accountId !== id || ranch.accountId !== id || ranch.state !== state
      || ranch.view !== view || ranch.shopId !== shop || ranch.retryBoundary !== retry
      || !ranch.canRefreshBoundary || ranch.quote || ranch.savingAutomation || ranch.closingQuotes
      || selectedBusy.value || (typeof document !== 'undefined' && document.hidden))
      return
    due = false
    if (!retry)
      lastBoundary.set(scope, next.at)
    refreshAtBoundary.value = false
    // A local refusal gets one read in the next budget window, never a loop.
    void ranch.refresh(view, shop, retry ? undefined : 'boundary')
  }
  const timer = setTimeout(() => {
    due = true
    check()
  }, retry ? 60000 : next.remainingMs + shineSettleMs)
  const stop = watch(() => [ranch.canRefreshBoundary, ranch.quote, ranch.savingAutomation, selectedBusy.value, ranch.closingQuotes], check)
  if (typeof document !== 'undefined')
    document.addEventListener?.('visibilitychange', check)
  onCleanup(() => {
    clearTimeout(timer)
    stop()
    if (typeof document !== 'undefined')
      document.removeEventListener?.('visibilitychange', check)
  })
}, { immediate: true })
const automationRoot = ref<HTMLElement | null>(null)
const automationSettings = ref<InstanceType<typeof RanchAutomationSettings> | null>(null)
async function openRanchSettings(target: 'shine' | 'feed') {
  const group = automationRoot.value?.querySelector('details')
  if (!group)
    return
  group.open = true
  if (target === 'shine')
    automationSettings.value?.showShine()
  else
    automationSettings.value?.showFeed()
  await nextTick()
  const card = group.querySelector<HTMLElement>(target === 'shine' ? '[data-shine-settings]' : '[data-feed-settings]')
  if (!card || !group.isConnected)
    return
  card.focus({ preventScroll: true })
  card.scrollIntoView({ block: 'center' })
}
const harvests = computed(() => animals.value.filter((row: any) => row.canHarvest).length + facilities.value.reduce((n: number, row: any) => n + (row.ranch?.shelves?.filter((s: any) => s.canCollect).length || 0), 0))
const giftSlots = computed<any[]>(() => ranch.state?.giftSlots || [])
const giftCount = computed(() => giftSlots.value.reduce((total, row) => total + row.count, 0))
function harvestAll() {
  if (harvests.value)
    return ranch.prepare('harvest', { all: true }, false, true)
  const first = giftSlots.value[0]
  if (first)
    return ranch.prepare('claimShineGift', { slot: first.slot }, false, true)
}
function hasGift(slot: number) {
  return giftSlots.value.some(row => row.slot === slot)
}
function isRaisedShine(row: any) {
  return !row.shineConflict && (row.shineCubId || row.mutation?.mutation_type === 2)
}
// Only the view may fill a missing line from aggregate bonuses. Keep inventory,
// automation and gift targets on the original identified entries.
const displayEntries = computed(() => {
  const display = shine.value?.display
  const entries = display?.entries || []
  const count = display?.unnamed ?? 0
  if (!display?.readOnly || display.effectConflict || !Number.isInteger(count) || count < 0 || count > 3)
    return entries
  const placed = entries.filter((entry: any) => entry.slot || entry.unnumbered)
  if (placed.length + count !== display.used || display.used > 3)
    return entries
  const remaining = (display.effects || []).flatMap((effect: any) =>
    Number.isInteger(effect.count) && effect.count > 0 && effect.count <= 3 ? Array.from({ length: effect.count }, () => effect) : [],
  )
  const matched = placed.every((entry: any) => {
    if (!entry.colorName && entry.known === false)
      return true
    const index = remaining.findIndex((effect: any) => entry.colorName && effect.colorName === entry.colorName)
    if (index < 0)
      return false
    remaining.splice(index, 1)
    return true
  })
  // Slot numbers come from the two actual lists, never their order or the bonus.
  const { panel, scene } = display.slotSources || {}
  const slots = count === 1 && panel?.length === display.used && scene?.length === display.used
    && placed.every((row: any) => row.slot && panel.includes(row.slot))
    && panel.every((slot: number) => Number.isSafeInteger(slot) && slot > 0 && scene.includes(slot))
    ? panel.filter((slot: number) => !placed.some((row: any) => row.slot === slot))
    : []
  const missing = Array.from({ length: count }, () => ({
    unnamed: true,
    name: '闪耀动物',
    slot: slots.length === 1 ? slots[0] : 0,
  }))
  const shown = [...placed, ...missing].sort((a: any, b: any) => (a.slot || Infinity) - (b.slot || Infinity))
  const gaps = shown.filter(row => !row.colorName)
  // Only a unique remaining colour can be attached to a specific position.
  const canLabel = matched && remaining.length === gaps.length
    && (remaining.every((effect: any) => effect.colorName === remaining[0].colorName)
      || gaps.every(row => row.unnamed && !row.slot))
  const labeled = shown.map((row) => {
    const effect = canLabel && !row.colorName && remaining.shift()
    return effect ? { ...row, colorName: effect.colorName, effect: effect.name } : row
  })
  return [...labeled, ...entries.filter((entry: any) => !entry.slot && !entry.unnumbered)]
})
const storedShine = computed(() => shine.value?.display?.entries?.filter((row: any) => row.known && !row.slot && !row.unnumbered && !row.locationUnknown).length || 0)
function displayedShineCount(count: number, placed = false) {
  const display = shine.value?.display
  if (!display || !Number.isSafeInteger(count) || count < 0)
    return '—'
  if (!display.readOnly || (placed && count === 3 && display.limit === 3))
    return count
  return count ? '≥' + count : '—'
}
function displaySlots(slots: number[] | null) {
  if (!Array.isArray(slots))
    return '未返回'
  const positions = [...new Set(slots.filter(id => Number.isInteger(id) && id > 0 && id <= 0x7FFFFFFF))].sort((a, b) => a - b)
  return positions.length ? positions.join('、') + ' 号位' : '未列出'
}
const shineStock = computed(() => {
  const cubs = (ranch.state?.cubs || []).filter((item: any) => item.shineCub && !item.locked && Number(item.count) > 0)
  const coops = facilities.value.filter((row: any) => row.active && row.ranch?.husbandryType === 1)
  const raised = animals.value.filter(isRaisedShine)
  const incomplete = shine.value?.coopCheck?.complete === false || animals.value.some((row: any) => row.shineConflict)
    || facilities.value.some((row: any) => (row.active && row.moduleType === 6 && !row.ranch)
      || (row.ranch?.husbandryType === 1 && Array.isArray(row.ranch.animals) && row.ranch.animals.length !== row.ranch.count))
  const free = (row: any) => row.ranch.openSlots ?? Math.max(0, row.ranch.capacity - row.ranch.count)
  return {
    cubs: cubs.reduce((total: number, item: any) => total + Number(item.count), 0),
    cub: cubs[0],
    raised,
    incomplete,
    coops: coops.map((row: any) => ({
      id: row.id,
      animals: [...(row.ranch.animals || [])].sort((a, b) => a.slot - b.slot),
    })),
    capacity: coops.reduce((total: number, row: any) => total + row.ranch.capacity, 0),
    occupied: coops.reduce((total: number, row: any) => total + row.ranch.count, 0),
    room: coops.reduce((total: number, row: any) => total + free(row), 0),
    coop: coops.find((row: any) => free(row) > 0),
    collectFirst: coops.some((row: any) => row.ranch.capacity > row.ranch.count && !free(row)),
  }
})
// Shelf slots are local to one facility. A second coop can reuse the same number.
function shineSlotKey(animal: { ranchId: string, slot: number }) {
  return `${animal.ranchId}-${animal.slot}`
}
const shineShelves = computed(() => {
  const result = new Map<string, string>()
  for (const animal of shineStock.value.raised) {
    if (!Number.isInteger(animal.slot) || !animal.ranchId)
      continue
    const coop = facilities.value.find((row: any) => row.id === animal.ranchId)
    const shelf = coop?.ranch?.shelves?.find((row: any) => row.slot === animal.slot && row.canCollect)
    if (!shelf)
      continue
    const detail = (shelf.products || []).filter((item: any) => Number(item.count) > 0)
      .map((item: any) => item.name + ' × ' + item.count).join('、')
    result.set(shineSlotKey(animal), detail || '可收取')
  }
  return result
})
const shinePick = computed(() => {
  const display = shine.value?.display
  if (!display || display.readOnly || !(display.used < display.limit))
    return null
  const color = ranch.automation?.policy?.shineColor
  return display.available?.find((row: any) => row.known && !row.slot && row.uid && (!color || row.color === color))
})
const shineStep = computed(() => {
  const { raised, cub, coop, collectFirst } = shineStock.value
  const mature = raised.filter((row: any) => row.canHarvest)
  const ready = raised.filter((row: any) => row.canProduce)
  const targets = (rows: any[]) => rows.map(row => ({ ranchId: row.ranchId, animalId: row.id }))
  if (mature.length)
    return { action: 'harvest', input: { targets: targets(mature) }, text: '收获闪耀动物 × ' + mature.length }
  if (ready.length)
    return { action: 'produce', input: { targets: targets(ready) }, text: '开始生产 × ' + ready.length }
  if (cub && coop)
    return { action: 'place', input: { itemId: cub.id, ranchId: coop.id, count: 1 }, text: '放养' + cub.name + ' × 1' }
  if ((shineShelves.value.size || (cub && collectFirst)) && harvests.value)
    return { action: 'harvest', input: { all: true }, text: '收获全部动物与货架 × ' + harvests.value }
  const gift = giftSlots.value[0]
  if (gift)
    return { action: 'claimShineGift', input: { slot: gift.slot }, text: `${gift.slot} 号位 · 领取闪耀礼包 × ${gift.count}` }
  const pick = shinePick.value
  if (pick)
    return { action: 'displayShine', input: { uid: pick.uid }, text: '放置' + pick.name + ' · ' + pick.score + ' 分' }
  return null
})
// Use the server's forecast. The timer only requests a new quantity.
const feedClock = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
})
const feedNotice = computed(() => {
  const at = ranch.state?.feedChange?.at
  if (Number.isSafeInteger(at) && at > ranch.state.serverTime && at - ranch.state.serverTime <= 7 * 86400000)
    return `预计 ${feedClock.format(at)} 耗尽（北京时间）`
  const machines = facilities.value.filter((row: any) => row.active && row.moduleType === 8)
  const empty = machines.length && machines.every((row: any) => row.feed?.count === 0 && row.feed.status > 0)
  return empty && animals.value.length ? '牧草机已空' : ''
})
const feedStrategy = computed(() => {
  const saved = ranch.automation
  const policy = saved?.policy
  if (!policy?.enabled)
    return policy ? '牧场自动化已暂停。' : ''
  if (policy.growGrass) {
    if (saved.forageOrderPending)
      return '正在核对购种记录，自种期间不买成品牧草。'
    const budget = policy.grassSeedDailyGold
    if (budget === 0)
      return '只用库存种子，不购种、不买成品牧草。'
    const spent = Number(saved.usage?.['forage:1001'] ?? 0)
    if (Number.isSafeInteger(budget) && budget > 0) {
      if (Number.isSafeInteger(spent) && spent >= budget)
        return '今日购种预算已用完，只用库存种子，不买成品牧草。'
      return `自种优先，每日购种上限 ${budget} 金币，不买成品牧草。`
    }
    return '自种优先，不买成品牧草。'
  }
  if (policy.smartFeed) {
    const threshold = policy.smartFeedThreshold
    const when = Number.isSafeInteger(threshold) && threshold > 0 ? `余量不超过 ${threshold} 份时` : '用空时'
    return `${when}先用背包牧草，缺口可用金券补购。`
  }
  return ''
})

const shineFeed = computed(() => {
  if (!shineStock.value.raised.some((animal: any) => animal.grassBlocked && !animal.canHarvest && !animal.canProduce))
    return null
  const machines = facilities.value.filter((row: any) => row.active && row.moduleType === 8)
  const complete = machines.length && machines.every((row: any) => Number.isSafeInteger(row.feed?.count) && row.feed.count >= 0)
  const total = complete ? machines.reduce((sum: number, row: any) => sum + row.feed.count, 0) : null
  const stock = ranch.state?.grass
  return {
    machine: Number.isSafeInteger(total) ? total : null,
    stock: /^\d+$/.test(String(stock)) ? stock : null,
  }
})
const shineAdvice = computed(() => {
  const { cubs, room, raised, collectFirst } = shineStock.value
  const display = shine.value?.display
  if (raised.some((row: any) => row.canHarvest))
    return '闪耀动物已成熟，收获后可查看新增装扮。'
  if (raised.some((row: any) => row.canProduce))
    return '闪耀动物可以生产，开启自动生产后按就绪状态执行。'
  if (shineShelves.value.size && !(cubs && room)) {
    const others = harvests.value - shineShelves.value.size
    return '闪耀动物的货架有产物。' + (others > 0 ? '整场收获还会收取其他 ' + others + ' 个目标。' : '收取货架产物后，动物会继续留在窝舍。')
  }
  if (raised.some((row: any) => row.grassBlocked))
    return '部分闪耀动物供草受限，补草后按牧场返回的进度更新。'
  if (cubs && !room && collectFirst)
    return '空位还有货架产物。先收取产物，自动放养会保留已有幼崽。'
  if (cubs)
    return room ? '窝舍有空位，优先放养库存里的闪耀幼崽。' : '窝舍已满。收获成熟动物后即可放养已有幼崽。'
  if (giftCount.value)
    return `有 ${giftCount.value} 个礼包可领。自动收获会优先腾出已满的展示位，装扮会继续加成。`
  if (shinePick.value)
    return '推荐' + shinePick.value.name + '，可提升' + shinePick.value.effect + '。按设定目标优先选高分装扮，只填空位。'
  if (display?.available?.length && display.used < display.limit)
    return '暂无符合托管目标的装扮。可在下方手动放置其他装扮。'
  if (raised.some((row: any) => row.stage === 3))
    return '闪耀动物已进入生产期。自动收获可收取货架产物和成熟动物。'
  if (raised.length)
    return '闪耀动物正在成长。开启自动生产与收获后可按阶段处理。'
  if (display?.readOnly)
    return '在养只统计窝舍里的闪耀动物。装扮只返回了部分记录，已暂停自动补齐和放置。'
  if (display?.used)
    return '已放置 ' + display.used + ' 件闪耀装扮。下方可查看加成和放置时间。'
  if (display?.entries.length)
    return '收获的闪耀动物已入库，可以放到空闲展示位。'
  if (!display)
    return '展示位和库存暂未返回完整清单。自动补齐会保留材料。'
  if (quotaSpent.value)
    return '下一轮开放前仍可放养、收获和查看已有动物。'
  return '在培育所获得幼崽，放入窝舍养至成熟。收获后可放置装扮。'
})
function hasShineProgress(animal: any) {
  const { stage, produceCount, maxProduceCount } = animal
  return [3, 4, 5].includes(stage)
    && Number.isSafeInteger(maxProduceCount) && maxProduceCount > 0
    && Number.isSafeInteger(produceCount) && produceCount >= 0 && produceCount <= maxProduceCount
}
function shinePhase(animal: any) {
  if (animal.canHarvest || animal.canProduce || animal.grassBlocked)
    return stage(animal)
  const now = Number(ranch.state?.serverTime)
  const next = [
    [animal.infantReadyAtMs, '进入成长期'], [animal.growReadyAtMs, '长成'],
    [animal.deliveringUntilMs, '生产完成'], [animal.produceReadyAtMs, '可生产'], [animal.matureReadyAtMs, '成熟'],
  ].filter(([value]) => Number(value) > now).sort((a, b) => Number(a[0]) - Number(b[0]))[0]
  if (!next)
    return stage(animal)
  const clock = new Date(Number(next[0])).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Shanghai' })
  return stage(animal) + ' · ' + clock + ' ' + next[1]
}
function placedLabel(at: number) {
  return new Date(at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}
const resetLabel = computed(() => {
  const at = shine.value?.remaining?.resetAt
  return at ? new Date(at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''
})
const producers = computed(() => animals.value.filter((row: any) => row.canProduce).length)
const hazards = computed(() => facilities.value.reduce((n: number, row: any) => n + (row.ranch?.hazards?.length || 0), 0))
const saleItems = computed(() => (ranch.state?.inventory || []).filter((row: any) => row.canSell === true))
function cap(...values: any[]) {
  try {
    return Number(values.reduce((n: bigint, v) => {
      const next = BigInt(v ?? 0)
      return next < n ? next : n
    }, 999n))
  }
  catch { return 0 }
}
function amount(key: string, fallback = 1) {
  const n = Number(quantities[key] || fallback)
  return Number.isSafeInteger(n) && n > 0 ? n : 0
}
function grassMax(facility: any) {
  return cap(ranch.state.grass, facility.capacity - facility.feed.count)
}
function grassAmount(facility: any) {
  return amount(`grass-${facility.id}`, grassMax(facility))
}
function saleName(item: any) {
  return item.shineSource ? `${item.name}（来自${item.shineSource}）` : item.name
}
function saleAmount(item: any) {
  return amount(`sell-${item.uid}`, cap(item.count))
}
function priceMax(good: any) {
  if (!good.available || !good.price)
    return 0
  const balance = ranch.state?.currencies?.find((row: any) => row.id === good.price.id)?.available
  try {
    return cap(good.maxCount, good.remaining ?? 999, BigInt(good.price.count) === 0n ? 999 : BigInt(balance || 0) / BigInt(good.price.count))
  }
  catch { return 0 }
}
const cubFilter = ref('全部')
const cubFilters = ['全部', '可购买', '窝', '棚']
watch(() => [ranch.accountId, ranch.shopId], () => { cubFilter.value = '全部' })
const visibleGoods = computed(() => {
  const shop = ranch.state?.shop
  const rows: any[] = shop?.goods || []
  if (shop?.shopId !== '5' || cubFilter.value === '全部')
    return rows
  if (cubFilter.value === '可购买')
    return rows.filter(row => priceMax(row) > 0).sort((a, b) => Number(b.requiredLevel || 0) - Number(a.requiredLevel || 0))
  return rows.filter(row => row.animal?.husbandry_type === cubFilter.value)
})

function choices(cub: any) {
  return facilities.value.filter((row: any) => row.ranch && row.ranch.husbandryType === cub.husbandryType && row.ranch.capacity > row.ranch.count)
}
function ranchId(cub: any) {
  return selectedRanch[cub.id] || choices(cub)[0]?.id || ''
}
function placeMax(cub: any) {
  const room = facilities.value.find((row: any) => row.id === ranchId(cub))?.ranch
  return cub.locked ? 0 : cap(cub.count, room ? room.capacity - room.count : 0, 50)
}
function stage(row: any) {
  if (row.canHarvest || row.canProduce)
    return row.canHarvest ? '可收获' : '可生产'
  const phase = ['未知', '幼崽期', '成长期', '生产期', '成熟期', '可收获'][row.stage] || '成长中'
  return row.grassBlocked ? `${phase} · 牧草受限` : phase
}
const message = computed(() => {
  const quote = ranch.quote
  if (!quote)
    return ''
  const notSent = quote.notSentMessage ? `操作未发出：${quote.notSentMessage}\n` : ''
  if (ranch.reviewNotice)
    return `${notSent}${ranch.reviewNotice}\n重新核对后会显示最新数量和费用，仍需你确认执行。`
  const extra = quote.followingGifts?.length
    ? `\n同时领取${quote.followingGifts.map((row: any) => `${row.slot} 号位闪耀礼包 × ${row.count}`).join('、')}。各位单独核对，发生变化就停止。`
    : ''
  const amount = Number.isSafeInteger(quote.count) && quote.count > 0
    ? `本次 ${quote.count + (quote.followingGifts?.length || 0)} 项。`
    : ''
  const costs = quote.costItems?.map((row: any) => `${saleName(row)} × ${row.count}`).join('、') || '无额外物品消耗'
  const rewards = quote.expectedRewards?.map((row: any) => `${row.name} × ${row.count}`).join('、')
  return `${notSent}${quote.renewed ? '已重新核对。\n' : ''}${amount}${extra}\n消耗：${costs}${rewards ? `\n预计获得：${rewards}` : ''}\n确认单 60 秒有效。确认后执行一次，结果不明不会自动重试。`
})
defineExpose({ refresh })
</script>

<template>
  <section id="ranch" class="ranch-panel rounded-2xl bg-white p-4 shadow-sm dark:bg-gray-800">
    <header class="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-emerald-50/70 p-3.5 dark:bg-emerald-950/30">
      <div class="flex min-w-0 items-center gap-3">
        <span class="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-emerald-500/15 text-emerald-600 dark:text-emerald-300">
          <span class="i-fas-tractor" />
        </span>
        <div class="min-w-0">
          <h2 class="text-lg font-semibold">
            牧场操作台
          </h2>
          <p class="mt-0.5 text-sm text-gray-500 dark:text-gray-400">
            动物、牧草、任务与好友牧场；消耗前都会确认数量。
          </p>
        </div>
      </div>
      <BaseButton variant="secondary" :loading="ranch.loading" :disabled="ranch.operating || ranch.acknowledging" @click="refresh()">
        刷新牧场
      </BaseButton>
    </header>
    <div ref="automationRoot">
      <RanchAutomationSettings
        ref="automationSettings"
        :key="accountId" :automation="ranch.automation" :state="ranch.optionState" :shops="ranch.optionShops"
        :loading="ranch.loadingOptions" :policy-error="ranch.error" :options-error="ranch.optionError" :saving="ranch.savingAutomation"
        @load="ranch.loadOptions" @retry-policy="ranch.loadAutomation" @save="ranch.saveAutomation"
      />
    </div>
    <nav class="ranch-tabs my-4 flex flex-wrap gap-1.5 rounded-xl bg-gray-100 p-1.5 dark:bg-gray-900" aria-label="牧场功能">
      <BaseButton v-for="tab in [{ id: 'animals', name: '动物与库存', icon: 'i-fas-horse' }, { id: 'shine', name: '闪耀培育', icon: 'i-fas-star' }, { id: 'shop', name: '幼崽与饲料商店', icon: 'i-fas-store' }, { id: 'tasks', name: '牧场任务', icon: 'i-fas-clipboard-check' }, { id: 'mallGift', name: '每日礼包', icon: 'i-fas-gift' }]" :key="tab.id" :variant="ranch.view === tab.id ? 'primary' : 'text'" :disabled="ranch.operating || ranch.preparing || ranch.acknowledging" @click="refresh(tab.id)">
        <span :class="[tab.icon, 'mr-1.5']" />
        <span v-if="tab.id === 'mallGift' && mallGift?.status === 'ready'" role="img" aria-label="可领取" class="mr-1 inline-block h-2 w-2 rounded-full bg-red-500" />
        {{ tab.name }}
      </BaseButton>
    </nav>
    <details ref="friendPanel" class="mb-4 rounded-xl border border-emerald-200/70 p-3 dark:border-emerald-900/60" @toggle="onFriendPanelToggle">
      <summary class="flex cursor-pointer items-center gap-2 font-medium">
        <span class="i-fas-user-friends text-emerald-500" />
        好友牧场
      </summary>
      <div class="mt-3 flex flex-wrap items-center gap-2">
        <select :value="selectedFriend" class="ranch-select" aria-label="选择好友牧场" :disabled="ranch.operating || ranch.preparing || !!ranch.quote" @change="selectFriend(($event.target as HTMLSelectElement).value)">
          <option value="">
            选择好友
          </option>
          <option v-for="row in friendOptions" :key="row.gid" :value="row.gid">
            {{ row.name }}{{ row.canSteal ? ' · 可偷' : '' }}{{ row.canHelp ? ' · 可清理' : '' }}
          </option>
        </select>
        <BaseButton variant="secondary" :disabled="friendBusy || ranch.operating || ranch.preparing || !!ranch.quote" @click="readFriend(selectedFriend || undefined)">
          {{ selectedFriend ? '刷新好友牧场' : '刷新好友列表' }}
        </BaseButton>
      </div>
      <p v-if="friendError || listError" role="alert" class="mt-2 text-sm text-amber-700 dark:text-amber-300">
        {{ friendError || listError }}
      </p>
      <p v-else-if="friendBusy" role="status" class="mt-2 text-sm text-gray-500">
        正在读取好友牧场…
      </p>
      <p v-else-if="friendLoaded && !friendOptions.length" class="mt-2 text-sm text-gray-500">
        {{ knownFriendsOnly ? '游戏暂未返回完整好友名单，可在好友页核对已知好友后刷新。' : '当前账号没有好友。' }}
      </p>
      <p v-if="friendLoaded && friendOptions.length && !listError && !listing" class="mt-2 text-sm text-gray-500">
        <template v-if="knownFriendsOnly">已读取 {{ friendOptions.length }} 名已知好友，游戏未返回完整名单。</template>本轮可偷 {{ friendSummary.steal }} 人 · 可清理 {{ friendSummary.clean }} 人。
      </p>
      <p v-if="progress || pause" role="status" class="mt-2 text-sm text-gray-500">
        {{ progress }} {{ pause }}
      </p>
      <p v-if="detailErrors" role="status" class="mt-2 text-sm text-amber-700 dark:text-amber-300">
        未能读取 {{ detailErrors }}
      </p>
      <div v-if="friendState" class="mt-2 flex flex-wrap gap-2">
        <BaseButton :disabled="ranch.blocked || friendBusy || !friendState.stealCount" @click="ranch.prepare('stealFriend', { hostGid: friendState.host })">
          偷取产物（{{ friendState.stealCount }} 个货架）
        </BaseButton>
        <BaseButton :disabled="ranch.blocked || friendBusy || !friendState.cleanCount || friendState.cleanHeld" @click="ranch.prepare('cleanFriend', { hostGid: friendState.host })">
          帮好友清理（{{ friendState.cleanCount }} 处）
        </BaseButton>
      </div>
      <p v-if="friendState?.cleanHeld" class="mt-2 text-sm text-amber-700 dark:text-amber-300">
        上次清理结果仍未知。原目标消失后可再次清理这位好友的牧场。
      </p>
    </details>
    <p v-if="ranch.error" role="alert" class="mb-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-800 dark:bg-amber-950 dark:text-amber-100">
      {{ ranch.error }}
      <span v-if="ranch.retryBoundary" class="block">正在显示上次数据，约一分钟后自动刷新一次。</span>
    </p>
    <p v-if="ranch.loading && !ranch.state" class="p-6 text-center text-sm text-gray-500">
      正在读取牧场状态…
    </p>
    <div v-if="ranch.result" role="status" class="mb-3 rounded-lg bg-slate-100 p-3 text-sm dark:bg-slate-900">
      <strong>{{ resultHeading }}</strong>
      <p>{{ ranch.result.label }} · {{ ranch.result.message }}</p>
      <p v-if="ranch.cleanOperationError && (ranch.uncertain || cleanDeferred)" role="alert" class="mt-2 text-sm text-amber-700 dark:text-amber-300">
        {{ ranch.cleanOperationError }}
      </p>
      <dl v-if="ranch.result.reconciliation" class="ranch-audit" aria-label="牧草核账明细">
        <template v-if="ranch.result.action === 'buy'">
          <div><dt>背包入账</dt><dd>预计 {{ ranch.result.reconciliation.expectedGrass }} · 实测 {{ ranch.result.reconciliation.observedGrass ?? '未能确定' }}</dd></div>
          <div><dt>金券支出</dt><dd>预计 {{ ranch.result.reconciliation.expectedTickets }} · 实测 {{ ranch.result.reconciliation.observedTickets ?? '未能确定' }}</dd></div>
        </template>
        <template v-else>
          <div><dt>本次预计投喂</dt><dd>{{ ranch.result.reconciliation.expectedGrass }}</dd></div>
          <div v-if="ranch.result.reconciliation.balanceVerified">
            <dt>背包核对扣除</dt><dd>{{ ranch.result.reconciliation.observedGrass }}</dd>
          </div>
          <div v-else>
            <dt>牧草扣除回执</dt><dd>{{ ranch.result.reconciliation.confirmedDebit ?? '未确认' }}</dd>
          </div>
          <div><dt>背包牧草前后净变化</dt><dd>{{ grassNetChange }}</dd></div>
          <div><dt>牧草机前后净变化</dt><dd>{{ ranch.result.reconciliation.observedMachine ?? '未读到' }}</dd></div>
        </template>
      </dl>
      <p v-if="ranch.result.completed">
        已确认 {{ ranch.result.completed }} 项
      </p>
      <p v-if="ranch.result.rewards?.length">
        已获得：{{ ranch.result.rewards.map((item: any) => `${item.name} × ${item.count}`).join('、') }}
      </p>
      <div v-if="ranch.uncertain || cleanDeferred" class="mt-2 flex flex-wrap gap-2">
        <BaseButton v-if="!cleanNotAdmitted" :disabled="ranch.operating || ranch.loading || ranch.acknowledging || ranch.readingCleanOperation || friendBusy" @click="refreshForReview">
          {{ cleanReview ? '检查清理状态' : ranch.result.friendGid ? '刷新好友牧场' : eggReview ? '查看任务进度' : giftReview ? '刷新礼包状态' : feedReview ? '查看最新数量' : ranch.result.automatic ? '查看最新状态' : '刷新并核对' }}
        </BaseButton>
        <BaseButton v-if="!ranch.result.automatic && !ranch.result.stealReview && !feedReview && !eggReview && (!cleanReview || cleanNotAdmitted)" :loading="ranch.acknowledging" :disabled="ranch.operating || ranch.loading || ranch.acknowledging || friendBusy || ranch.readingCleanOperation" @click="ranch.acknowledge()">
          {{ cleanNotAdmitted ? '取消未发送的确认单' : '已核对，允许继续' }}
        </BaseButton>
      </div>
    </div>
    <p v-if="ranch.state?.sceneRecoveryRequired" class="mb-3 text-sm text-amber-600">
      正在恢复农场，已暂停后续牧场操作。
    </p>
    <template v-if="ranch.state">
      <div class="mb-4 flex flex-wrap gap-3 rounded-lg bg-emerald-50 p-3 text-sm dark:bg-emerald-950">
        <span>牧草库存：<strong>{{ ranch.state.grass }}</strong></span>
        <span v-for="coin in ranch.state.currencies?.filter((row: any) => !['1007', '1008'].includes(row.id))" :key="coin.id">{{ coin.name }}：{{ coin.total }}</span>
      </div>
      <template v-if="ranch.view === 'animals'">
        <div class="mb-4 grid grid-cols-2 gap-2 lg:grid-cols-4">
          <BaseButton variant="primary" :disabled="ranch.blocked || !producers" @click="ranch.prepare('produce', { all: true })">
            <span class="i-fas-egg mr-1.5" />
            一键生产（{{ producers }}）
          </BaseButton>
          <BaseButton variant="primary" :disabled="ranch.blocked || (!harvests && !giftCount)" :title="giftCount ? `包含闪耀礼包 × ${giftCount}` : undefined" @click="harvestAll">
            <span class="i-fas-box-open mr-1.5" />
            一键收获（{{ harvests + giftCount }}）
          </BaseButton>
          <BaseButton variant="secondary" :disabled="ranch.blocked || !hazards" @click="ranch.prepare('clean')">
            <span class="i-fas-broom mr-1.5" />
            清理牧场（{{ hazards }}）
          </BaseButton>
          <BaseButton variant="secondary" :disabled="ranch.blocked || !saleItems.length" @click="ranch.prepare('sell', { all: true })">
            <span class="i-fas-coins mr-1.5" />
            批量出售产物（{{ saleItems.length }} 批）
          </BaseButton>
        </div>
        <p v-if="giftCount" class="mb-4 flex flex-wrap items-center gap-2 rounded-lg bg-amber-400/10 px-3 py-2.5 text-sm">
          <span class="i-fas-gift text-amber-500" aria-hidden="true" />
          一键收获包含 {{ giftSlots.length }} 个展示位的 {{ giftCount }} 个闪耀礼包
        </p>
        <details v-if="saleItems.length" class="mb-4 rounded-lg border border-gray-200 p-3 dark:border-gray-700">
          <summary class="cursor-pointer text-sm font-medium">
            按批次出售
          </summary>
          <ul class="mt-2 divide-y divide-gray-100 dark:divide-gray-800">
            <li v-for="item in saleItems" :key="`${item.id}:${item.uid}`" class="flex flex-wrap items-center gap-2 py-2 text-sm">
              <div class="min-w-28 flex-1">
                <span class="font-medium">{{ item.name }} × {{ item.count }}</span>
                <span v-if="item.shineSource" class="ml-1 inline-flex items-center gap-1 rounded-md bg-amber-50 px-1.5 py-0.5 text-xs text-amber-800 dark:bg-amber-900/35 dark:text-amber-200">
                  <span class="i-fas-star text-2.5" aria-hidden="true" />来自{{ item.shineSource }}
                </span>
                <div class="mt-0.5 text-xs text-gray-600 tabular-nums dark:text-gray-300">
                  {{ item.sellPrices?.map((price: any) => `${price.name}×${price.count}`).join('、') }} / 件
                </div>
              </div>
              <input v-model="quantities[`sell-${item.uid}`]" class="ranch-quantity" type="number" min="1" :max="cap(item.count)" :aria-label="`${saleName(item)}出售数量`" :placeholder="String(cap(item.count))">
              <BaseButton :disabled="ranch.blocked || !saleAmount(item) || saleAmount(item) > cap(item.count)" @click="ranch.prepare('sell', { uid: item.uid, itemId: item.id, count: saleAmount(item) })">
                出售 {{ saleAmount(item) }} 件
              </BaseButton>
            </li>
          </ul>
        </details>
        <div v-if="feedNotice" class="auto-surface auto-row auto-note mb-4 text-sm" role="status" data-feed-status>
          <div class="min-w-0">
            <p class="font-semibold tabular-nums">
              <span class="i-carbon-sprout mr-1" aria-hidden="true" />
              {{ feedNotice }}
            </p>
            <p v-if="feedStrategy" class="mt-1 leading-relaxed">
              {{ feedStrategy }}
            </p>
          </div>
          <button
            v-if="ranch.automation?.policy"
            type="button" class="auto-button" @click="openRanchSettings('feed')"
          >
            查看供草设置
            <span aria-hidden="true" class="i-carbon-arrow-right" />
          </button>
        </div>
        <div class="grid gap-3 lg:grid-cols-2">
          <article v-for="facility in facilities" :id="`ranch-facility-${facility.id}`" :key="facility.id" ref="facilityCards" tabindex="-1" class="ranch-card min-w-0 rounded-xl border border-gray-200 p-3.5 shadow-sm dark:border-gray-700">
            <h3 class="flex items-center gap-2 font-semibold">
              <span class="i-fas-warehouse text-emerald-500" />
              {{ facility.name }}
              <span class="rounded-full bg-emerald-100 px-2 py-0.5 text-xs text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300">Lv.{{ facility.level }}</span>
            </h3>
            <div v-if="facility.upgrade" class="my-3 rounded-lg bg-emerald-50 p-3 text-sm dark:bg-emerald-950">
              <template v-if="facility.active && facility.upgrade.nextLevel">
                <p class="font-medium">
                  容量 {{ facility.capacity }} → {{ facility.upgrade.nextCapacity }}
                </p>
                <p v-if="facility.upgrade.status === 'available' || facility.upgrade.status === 'not_available'" class="my-1">
                  牧场 {{ facility.upgrade.requiredLevel }} 级可升 · 耗时 {{ facility.upgrade.durationSec }} 秒
                </p>
                <p v-if="facility.upgrade.canStart && facility.upgrade.costs?.length" class="mb-2">
                  预计消耗 {{ facility.upgrade.costs.map(costLabel).join('、') }}
                </p>
              </template>
              <BaseButton v-if="facility.upgrade.canStart || (facility.active && facility.upgrade.nextLevel && facility.upgrade.status === 'not_available')" :disabled="ranch.blocked || !facility.upgrade.canStart" @click="ranch.prepare('upgrade', { facilityId: facility.id })">
                升级至 {{ facility.upgrade.nextLevel }} 级
              </BaseButton>
              <template v-else-if="facility.upgrade.status === 'in_progress' || facility.upgrade.canComplete">
                <p v-if="facility.upgrade.status === 'in_progress' && secondsRemaining(facility.upgrade) > 0">
                  正在升级至 {{ facility.upgrade.nextLevel }} 级，约剩 {{ secondsRemaining(facility.upgrade) }} 秒
                </p>
                <BaseButton v-else :disabled="ranch.blocked" @click="ranch.prepare('completeUpgrade', { facilityId: facility.id })">
                  完成升级
                </BaseButton>
              </template>
              <p v-if="facility.active && [1, 2].includes(facility.upgradeState) && (facility.ranch || facility.feed)" class="my-1 text-emerald-800 dark:text-emerald-200">
                升级期间仍按当前容量{{ facility.ranch ? '放养' : '补草' }}，完成后再使用新增容量。
              </p>
              <p v-if="facility.upgrade.reason && facility.upgrade.status !== 'in_progress'" class="text-gray-600 dark:text-gray-300">
                {{ facility.upgrade.reason }}
              </p>
            </div>
            <template v-if="facility.feed">
              <p class="my-2 text-sm">
                牧草机 {{ facility.feed.count }} / {{ facility.capacity }}
                <span v-if="!feedNotice && facility.feed.remainingSec != null"> · 读取时约剩 {{ Math.ceil(Number(facility.feed.remainingSec) / 60) }} 分钟</span>
                <span v-else-if="!feedNotice"> · 当前未提供计时</span>
              </p>
              <div class="flex flex-wrap items-center gap-2">
                <input v-model="quantities[`grass-${facility.id}`]" class="ranch-quantity" type="number" min="1" :max="grassMax(facility)" :aria-label="`${facility.name}补草数量`" :placeholder="String(grassMax(facility))">
                <BaseButton :disabled="ranch.blocked || !grassAmount(facility) || grassAmount(facility) > grassMax(facility)" @click="ranch.prepare('addGrass', { facilityId: facility.id, count: grassAmount(facility) })">
                  补草 {{ grassAmount(facility) }} 份
                </BaseButton>
              </div>
            </template>
            <template v-if="facility.ranch">
              <p class="my-2 text-sm text-gray-500">
                动物 {{ facility.ranch.count }} / {{ facility.ranch.capacity }}
              </p>
              <p v-if="!facility.ranch.animals.length" class="py-3 text-sm text-gray-500">
                栏舍为空，可从背包放养或购买幼崽。
              </p>
              <div v-for="animal in facility.ranch.animals" :key="animal.id" class="flex flex-wrap items-center justify-between gap-2 border-t border-gray-100 py-2 dark:border-gray-700">
                <div>
                  <span class="font-medium" :class="{ 'text-amber-800 dark:text-amber-300': isRaisedShine(animal) }">{{ animal.name }}</span>
                  <span class="ml-2 text-sm text-gray-500">{{ stage(animal) }}</span>
                </div>
                <div class="flex gap-2">
                  <BaseButton v-if="animal.canProduce" :disabled="ranch.blocked" @click="ranch.prepare('produce', { targets: [{ ranchId: facility.id, animalId: animal.id }] })">
                    生产
                  </BaseButton>
                  <BaseButton v-if="animal.canHarvest" :disabled="ranch.blocked" @click="ranch.prepare('harvest', { targets: [{ ranchId: facility.id, animalId: animal.id }] })">
                    收获
                  </BaseButton>
                </div>
              </div>
            </template>
          </article>
        </div>
        <h3 class="mb-2 mt-5 font-semibold">
          背包幼崽
        </h3>
        <p v-if="!ranch.state.cubs.length" class="text-sm text-gray-500">
          暂无幼崽，可到幼崽商店购买。
        </p>
        <div v-for="cub in ranch.state.cubs" :key="cub.uid" class="mb-2 flex flex-wrap items-center gap-2 rounded-lg bg-gray-50 p-3 dark:bg-gray-900">
          <span class="min-w-28 flex-1">{{ cub.name }} × {{ cub.count }} <span v-if="cub.locked" class="text-sm text-amber-600">已锁定</span></span>
          <select :value="ranchId(cub)" class="ranch-select" :aria-label="`${cub.name}放养栏舍`" @change="selectedRanch[cub.id] = ($event.target as HTMLSelectElement).value">
            <option value="">
              {{ choices(cub)[0]?.name || '没有匹配的空位' }}
            </option>
            <option v-for="facility in choices(cub)" :key="facility.id" :value="facility.id">
              {{ facility.name }}（剩余 {{ facility.ranch.capacity - facility.ranch.count }}）
            </option>
          </select>
          <input v-model="quantities[`cub-${cub.id}`]" class="ranch-quantity" type="number" min="1" :max="placeMax(cub)" :aria-label="`${cub.name}放养数量`" placeholder="1">
          <BaseButton :disabled="ranch.blocked || placeMax(cub) < 1" @click="quantities[`cub-${cub.id}`] = String(placeMax(cub))">
            最大
          </BaseButton>
          <BaseButton :disabled="ranch.blocked || !ranchId(cub) || amount(`cub-${cub.id}`) > placeMax(cub)" @click="ranch.prepare('place', { itemId: cub.id, ranchId: ranchId(cub), count: amount(`cub-${cub.id}`) })">
            放养
          </BaseButton>
        </div>
      </template>
      <RanchAlbum
        v-else-if="ranch.view === 'album'" :album="ranch.state.album"
        :busy="ranch.operating || ranch.preparing || ranch.acknowledging"
        :blocked="ranch.blocked || !!ranch.quote"
        :automatic="!!(ranch.automation?.policy?.enabled && ranch.automation?.policy?.albumRewards)"
        @back="refresh('shine')" @claim="ranch.prepare('claimAlbum', {})"
      />
      <section v-else-if="ranch.view === 'shine'" class="space-y-5" aria-label="闪耀培育所">
        <header class="rounded-2xl bg-gradient-to-br from-teal-900 via-teal-800 to-emerald-700 p-5 text-white">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <h3 class="inline-flex items-center gap-2 text-xl font-bold">
              <span class="i-fas-star text-amber-300" /> 动物培育所
            </h3>
            <button v-if="ranch.automation?.policy?.shineResearch !== undefined" type="button" class="min-h-10 inline-flex items-center gap-1 rounded-full bg-white/15 px-3 py-1 text-sm font-medium hover:bg-white/25 focus-visible:outline" @click="openRanchSettings('shine')">
              {{ ranch.automation.policy.enabled && ranch.automation.policy.shineResearch ? '托管设置' : '配置闪耀托管' }}
              <span class="i-carbon-chevron-right" aria-hidden="true" />
            </button>
          </div>
          <p v-if="!shine" class="mt-3 text-sm">{{ ranch.loading ? '正在读取培育次数…' : '请刷新培育所查看新状态' }}</p>
          <div v-else-if="shine.activation" class="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-white/10 p-4 text-sm">
            <span>已达开放等级。启用后可选择幼崽，开启自动培育也能完成这一步。</span>
            <BaseButton variant="secondary" :disabled="ranch.blocked || !!ranch.quote" @click="ranch.prepare('activateLab', { facilityId: shine.activation })">
              启用培育所
            </BaseButton>
          </div>
          <p v-else-if="!shine.unlocked" class="mt-3 text-sm">{{ shine.eligible ? '当前地图未提供可启用的培育所。' : '牧场达到 26 级后可启用。' }}</p>
          <template v-else-if="shine.remaining">
            <div class="mt-5 grid grid-cols-2 gap-3 text-sm">
              <div class="rounded-xl bg-white/10 p-3">
                松果次数
                <strong class="mt-1 block text-2xl tabular-nums">{{ shine.remaining.pine }} / {{ shine.remaining.pineTotal }}</strong>
              </div>
              <div class="rounded-xl bg-white/10 p-3">
                额外点券次数
                <strong class="mt-1 block text-2xl tabular-nums">{{ shine.remaining.coupons }}</strong>
              </div>
            </div>
            <p class="mt-3 text-xs leading-relaxed text-teal-50">下次刷新 {{ resetLabel }}（北京） · 松果次数仍需消耗松果和金券。点券不足时不使用钻石。</p>
          </template>
          <p v-else class="mt-3 text-sm">未读到有效的本轮次数，培育暂停。</p>
        </header>
        <button v-if="shine?.unlocked" type="button" class="flex min-h-12 w-full items-center gap-2 rounded-xl border border-teal-600/20 bg-teal-500/5 px-4 text-left text-sm font-semibold hover:bg-teal-500/10" :disabled="ranch.operating || ranch.preparing || ranch.acknowledging || ranch.loading" @click="refresh('album')">
          <span class="i-carbon-book text-lg text-teal-600 dark:text-teal-300" aria-hidden="true" />
          五色图鉴
          <span class="ml-auto text-xs font-normal opacity-75">查看收集进度</span>
          <span class="i-carbon-chevron-right" aria-hidden="true" />
        </button>
        <div v-if="shine?.unlocked" class="rounded-2xl border border-teal-500/20 bg-teal-500/5 p-4">
          <div class="grid grid-cols-3 divide-x divide-teal-600/15 text-center text-xs">
            <div>待放养<strong class="mt-1 block text-xl tabular-nums">{{ shineStock.cubs }}</strong></div>
            <div>在养闪耀<strong class="mt-1 block text-xl tabular-nums">{{ shineStock.incomplete ? (shineStock.raised.length ? '≥' + shineStock.raised.length : '—') : shineStock.raised.length }}</strong></div>
            <div>窝舍空位<strong class="mt-1 block text-xl tabular-nums">{{ shineStock.incomplete || !shineStock.coops.length ? '—' : shineStock.room }}</strong></div>
          </div>
          <div class="mt-3 flex flex-wrap justify-center gap-x-4 gap-y-2 rounded-xl bg-white/70 px-2 py-2 text-xs font-medium tabular-nums dark:bg-black/15" role="group" aria-label="闪耀装扮概览">
            <span class="inline-flex items-center gap-1 text-teal-800 dark:text-teal-200">
              <span class="i-carbon-star-filled" aria-hidden="true" />展示中 {{ displayedShineCount(shine.display?.used, true) }}
            </span>
            <span class="inline-flex items-center gap-1 text-violet-800 dark:text-violet-200">
              <span class="i-carbon-box" aria-hidden="true" />已入库 {{ displayedShineCount(storedShine) }}
            </span>
          </div>
          <p v-if="shineStock.incomplete" class="mt-3 rounded-lg bg-amber-500/10 px-3 py-2 text-sm text-amber-900 dark:text-amber-200">
            窝舍记录不完整，仅列出已核实的闪耀动物。自动补齐已暂停。
          </p>
          <details v-else-if="shineStock.coops.length && shineStock.occupied" :open="!shineStock.raised.length" class="mt-2 text-sm" aria-label="窝舍明细">
            <summary class="cursor-pointer py-1 font-medium text-teal-800 dark:text-teal-200">
              窝舍明细
              <span class="ml-1 text-xs tabular-nums opacity-85">已占 {{ shineStock.occupied }}/{{ shineStock.capacity }}</span>
              <span v-if="shine.coopCheck?.recovered" class="ml-1 text-xs">复核找回 {{ shine.coopCheck.recovered }} 只</span>
            </summary>
            <div v-for="(coop, index) in shineStock.coops" :key="coop.id" class="mt-1 grid grid-cols-1 gap-1 sm:grid-cols-2">
              <p v-if="shineStock.coops.length > 1" class="text-xs font-medium opacity-75 sm:col-span-2">窝舍 {{ Number(index) + 1 }}</p>
              <div v-for="row in coop.animals" :key="row.id" class="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-white/65 px-2.5 py-1.5 text-xs dark:bg-black/15">
                <span class="tabular-nums opacity-70">{{ row.slot }} 号位</span>
                <strong :class="{ 'text-teal-800 dark:text-teal-200': isRaisedShine(row) }">{{ row.name }}</strong>
                <span class="ml-auto opacity-80">{{ stage(row) }}</span>
              </div>
            </div>
          </details>
          <p class="mt-3 border-t border-teal-600/15 pt-3 text-sm leading-relaxed">{{ shineAdvice }}</p>
          <div v-if="shineFeed" class="auto-surface auto-row auto-note is-cost mt-3 text-sm" role="status" data-feed-status>
            <div class="min-w-0">
              <p class="font-semibold tabular-nums">
                <span v-if="shineFeed.machine !== null">牧草机余量 {{ shineFeed.machine }} 份</span>
                <span v-else>牧草机余量 —</span>
                · 背包 {{ shineFeed.stock === null ? '—' : `${shineFeed.stock} 份` }}
              </p>
              <p v-if="feedNotice" class="mt-1 tabular-nums">
                {{ feedNotice }}
              </p>
              <p v-if="feedStrategy" class="mt-1 leading-relaxed">
                {{ feedStrategy }}
              </p>
            </div>
            <button
              v-if="ranch.automation?.policy"
              type="button" class="auto-button" @click="openRanchSettings('feed')"
            >
              查看供草设置
              <span aria-hidden="true" class="i-carbon-arrow-right" />
            </button>
          </div>
          <p v-if="refreshAtBoundary" class="mt-2 inline-flex items-center gap-1.5 text-xs text-teal-800 dark:text-teal-200">
            <span aria-hidden="true" class="i-carbon-time" />
            培育次数、阶段、供草与产出到点自动刷新，确认时暂停
          </p>
          <ul v-if="shineStock.raised.length" aria-label="在养闪耀动物" class="mt-2 space-y-1.5">
            <li v-for="animal in shineStock.raised" :key="animal.ranchId + '-' + animal.id" class="flex flex-wrap items-center justify-between gap-1 rounded-lg bg-white/75 px-2.5 py-2 text-xs dark:bg-slate-900/55">
              <span class="inline-flex items-center gap-1.5 font-semibold">
                <span class="i-carbon-star-filled text-amber-500" aria-hidden="true" />
                {{ animal.name }}
                <span v-if="animal.shineFromScene && animal.slot > 0" class="rounded-md bg-teal-600/10 px-1.5 py-0.5 font-medium text-teal-800 dark:text-teal-200">{{ animal.slot }} 号窝位</span>
              </span>
              <span class="tabular-nums">{{ shinePhase(animal) }}</span>
              <div v-if="hasShineProgress(animal) || shineShelves.has(shineSlotKey(animal))" class="w-full flex flex-wrap items-center justify-between gap-1.5 tabular-nums">
                <span v-if="hasShineProgress(animal)" class="opacity-80">
                  生产 {{ animal.produceCount }}/{{ animal.maxProduceCount }}
                </span>
                <span v-if="shineShelves.has(shineSlotKey(animal))" class="rounded-md bg-teal-500/10 px-2 py-1 text-teal-800 font-medium dark:text-teal-200">
                  货架可收 · {{ shineShelves.get(shineSlotKey(animal)) }}
                </span>
              </div>
            </li>
          </ul>
          <BaseButton v-if="shineStep" class="mt-3 w-full sm:w-auto" variant="primary" :disabled="ranch.blocked || !!ranch.quote" @click="ranch.prepare(shineStep.action, shineStep.input)">
            {{ shineStep.text }}
          </BaseButton>
          <button v-if="shineStock.cubs || shineStock.raised.length" type="button" class="mt-2 inline-flex min-h-10 items-center text-sm font-semibold text-teal-800 dark:text-teal-300" :class="{ 'sm:ml-4': shineStep }" @click="refresh('animals')">
            查看动物与库存 <span class="i-carbon-chevron-right" />
          </button>
        </div>
        <section v-if="shineCollection || collectHint" aria-label="闪耀品种收集" class="rounded-2xl border border-slate-400/20 bg-white p-4 dark:bg-slate-800">
          <div class="flex items-center justify-between gap-2">
            <h4 class="inline-flex items-center gap-2 font-semibold"><span class="i-carbon-catalog text-teal-600 dark:text-teal-300" /> 品种收集</h4>
            <strong v-if="shineCollection" class="tabular-nums text-teal-800 dark:text-teal-200">{{ shineCollection.count }} / {{ shineCollection.rows.length }}</strong>
          </div>
          <ul v-if="shineCollection" class="mt-3 grid grid-cols-4 gap-1.5 text-center text-xs sm:gap-3">
            <li v-for="item in shineCollection.rows" :key="item.animalId" class="flex min-w-0 flex-col items-center gap-1 rounded-xl border py-2"
              :class="item.status === 'missing' ? 'border-dashed border-slate-400/40 text-slate-600 dark:text-slate-300' : 'border-teal-500/20 bg-teal-500/10 text-teal-900 dark:text-teal-100'">
              <strong class="text-sm">{{ item.name }}</strong>
              <span>{{ shineStages[item.status] }}</span>
            </li>
          </ul>
          <p v-if="collectHint" class="mt-3 text-sm leading-relaxed">{{ collectHint }}</p>
        </section>
        <div v-if="shine?.gifts != null && (shine.gifts !== '0' || shine.display?.used)" class="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-amber-400/10 px-4 py-3 text-sm">
          <strong class="inline-flex min-w-0 items-center gap-2"><span class="i-fas-gift shrink-0 text-amber-500" aria-hidden="true" /> 背包内的闪耀礼包 × {{ shine.gifts }}</strong>
          <span v-if="giftCount" class="inline-flex items-center gap-1.5 rounded-full bg-amber-100 px-2.5 py-1 text-xs text-amber-900 font-medium tabular-nums dark:bg-amber-400/15 dark:text-amber-200">
            展示位待领 {{ giftCount }} 个
          </span>
          <span class="w-full text-xs leading-relaxed opacity-80">一键收获和自动收获会将礼包放入牧场背包。可在游戏的牧场道具里打开。</span>
        </div>
        <section v-if="shine?.display" aria-label="现有闪耀动物" class="rounded-2xl border border-slate-400/25 bg-white p-4 shadow-sm dark:bg-slate-800">
          <h4 class="flex flex-wrap items-center justify-between gap-2 font-semibold">
            <span class="inline-flex items-center gap-1.5"><span class="i-carbon-star-filled text-amber-500" aria-hidden="true" />现有闪耀动物</span>
            <span v-if="shine.display.readOnly" class="rounded-full bg-amber-500/10 px-2.5 py-1 text-xs text-amber-900 dark:text-amber-200">部分记录 · 暂停放置</span>
            <span v-else class="text-sm tabular-nums opacity-75">闪耀装扮 {{ shine.display.used }} / {{ shine.display.limit }}</span>
          </h4>
          <div v-if="shine.display.entries.length || shine.display.used" class="mt-2 flex flex-wrap items-center gap-2 text-xs tabular-nums">
            <span class="inline-flex items-center gap-1 rounded-lg bg-violet-500/10 px-2 py-1 font-medium text-violet-800 dark:text-violet-200">
              <span class="i-carbon-box" aria-hidden="true" />已入库 {{ displayedShineCount(storedShine) }}
            </span>
            <span class="inline-flex items-center gap-1 rounded-lg bg-teal-500/10 px-2 py-1 font-medium text-teal-800 dark:text-teal-200">
              <span class="i-carbon-star-filled" aria-hidden="true" />已放置 {{ displayedShineCount(shine.display.used, true) }}
            </span>
            <span class="opacity-75">装扮不计入在养数量</span>
          </div>
          <dl v-if="shine.display.readOnly && shine.display.slotSources" aria-label="展示位来源" class="mt-3 grid gap-2 text-xs sm:grid-cols-2">
            <div class="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-slate-500/5 px-3 py-2">
              <dt class="opacity-75">装扮清单</dt>
              <dd class="font-semibold tabular-nums">{{ displaySlots(shine.display.slotSources.panel) }}</dd>
            </div>
            <div class="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-slate-500/5 px-3 py-2">
              <dt class="opacity-75">进场记录</dt>
              <dd class="font-semibold tabular-nums">{{ displaySlots(shine.display.slotSources.scene) }}</dd>
            </div>
          </dl>
          <p v-if="shine.display.effectConflict" class="mt-3 rounded-lg bg-amber-500/10 px-3 py-2 text-xs leading-relaxed">
            加成与摆放记录不一致。只统计能核实的展示位，已暂停自动补齐和放置。
          </p>
          <p v-else-if="shine.display.unnamed" class="mt-3 rounded-lg bg-teal-600/8 px-3 py-2 text-xs leading-relaxed">
            加成已生效，其中 {{ shine.display.unnamed }} 件缺少动物明细。仅展示已确认的位号和计时。
          </p>
          <div v-if="shine.display.effects.length" aria-label="当前展示加成" class="mt-2 flex flex-wrap gap-2">
            <span v-for="effect in shine.display.effects" :key="effect.name" class="rounded-full bg-teal-500/10 px-3 py-1 text-xs">
              <strong v-if="effect.colorName" class="mr-1">{{ effect.colorName }}</strong>
              {{ effect.name }} +{{ effect.value / 100 }}% · {{ effect.count }} 件
            </span>
          </div>
          <p v-if="!shine.display.entries.length && !shine.display.unnamed && !shine.display.effectConflict" class="mt-3 text-sm opacity-75">
            {{ shine.display.readOnly ? '展示位没有可核实的成体，已暂停自动补齐和放置。' : '收获闪耀动物后，装扮会出现在这里。' }}
          </p>
          <div v-for="(entry, idx) in displayEntries" :key="entry.slot ? `slot-${entry.slot}` : entry.uid || `unplaced-${idx}`" class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-400/20 py-3 text-sm">
            <img v-if="entry.image" :src="entry.image" alt="" class="h-11 w-11 shrink-0 rounded-xl">
            <div class="min-w-0 flex-1 basis-36">
              <strong>{{ entry.reportedAdult ? `闪耀${entry.reportedAdult}` : entry.name }}</strong>
              <span v-if="shinePick && entry.uid === shinePick.uid" class="ml-1 rounded-md bg-teal-500/10 px-1.5 py-0.5 text-xs font-semibold text-teal-800 dark:text-teal-200">推荐</span>
              <span v-if="entry.colorName" class="ml-2 inline-flex rounded-md bg-violet-500/10 px-1.5 py-0.5 text-xs font-medium">{{ entry.colorName }} {{ entry.tierName }}</span>
              <p v-if="entry.reportedAdult" class="mt-1 text-xs opacity-80">
                {{ entry.effect ? `${entry.effect} · ` : '' }}按成体记录显示
              </p>
              <p v-else-if="entry.unnamed || (entry.known === false && entry.animalId === '')" class="mt-1 text-xs opacity-80">
                {{ entry.effect ? `${entry.effect} · ` : '' }}未返回品种
              </p>
              <p v-else-if="entry.known === false && !entry.colorName" class="mt-1 text-xs opacity-80">
                展示位未返回成色
              </p>
              <p v-else-if="entry.known === false && !entry.score" class="mt-1 text-xs opacity-80">
                {{ entry.effect || '已确认品种' }}
              </p>
              <p v-else class="mt-1 text-xs opacity-80">{{ entry.effect || '未识别加成' }} · {{ entry.score }} 分</p>
            </div>
            <strong v-if="entry.unnamed && !entry.slot" class="text-xs text-teal-800 dark:text-teal-200">已放置（加成记录）</strong>
            <div v-else-if="entry.slot || entry.unnumbered" class="w-full flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 sm:block sm:w-auto sm:text-right">
              <strong class="text-teal-700 dark:text-teal-300">已放置 · {{ entry.slot ? `${entry.slot} 号位` : '未返回位号' }}</strong>
              <p v-if="entry.placedAt" class="text-xs tabular-nums opacity-75 sm:mt-1">{{ placedLabel(entry.placedAt) }}（北京）</p>
            </div>
            <strong v-else-if="entry.locationUnknown" class="text-xs text-amber-800 dark:text-amber-200">未返回位置</strong>
            <strong v-else-if="shine.display.readOnly" class="rounded-lg bg-teal-600/10 px-2.5 py-1 text-xs text-teal-800 dark:text-teal-200">已入库</strong>
            <BaseButton v-else class="w-full sm:w-auto" variant="secondary" :disabled="!entry.known || ranch.blocked || !!ranch.quote || shine.display.used >= shine.display.limit" @click="ranch.prepare('displayShine', { uid: entry.uid })">
              放置装扮
            </BaseButton>
            <section v-if="(entry.slot || entry.unnumbered) && entry.production" class="min-w-0 w-full rounded-xl bg-teal-500/8 px-3 py-2.5 tabular-nums dark:bg-teal-400/10" :aria-label="entry.slot ? `${entry.slot} 号位产出` : `${entry.name}展示产出`">
              <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
                <strong class="inline-flex items-center gap-1.5 text-teal-800 dark:text-teal-200">
                  <span class="i-fas-box-open text-xs" aria-hidden="true" />展示产出 × {{ entry.production.count }}
                </strong>
                <span v-if="entry.production.nextAt" class="text-sm font-medium">{{ productionTime(entry.production.nextAt) }}</span>
                <span v-else-if="entry.production.nextAt === null" class="rounded-lg bg-amber-500/15 px-2 py-1 text-xs font-medium text-amber-900 dark:text-amber-200">产出已满</span>
              </div>
              <template v-if="entry.production.nextAt">
                <div class="my-2 h-1.5 overflow-hidden rounded-full bg-teal-700/10 dark:bg-teal-100/15" aria-hidden="true">
                  <div class="h-full rounded-full bg-teal-600 dark:bg-teal-400" :style="{ width: displayProgress(entry.production) }" />
                </div>
                <div class="flex flex-wrap justify-between gap-x-1 gap-y-1 text-xs leading-relaxed opacity-80">
                  <span>每 {{ entry.production.intervalMs / 3600000 }} 小时一轮</span>
                  <span>下轮 {{ displayClock.format(entry.production.nextAt) }}（北京）</span>
                </div>
              </template>
              <div v-if="hasGift(entry.slot)" class="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-teal-600/15 pt-2.5">
                <span class="text-xs text-teal-900 dark:text-teal-100">领取后保留装扮与加成</span>
                <BaseButton variant="primary" class="min-h-10 w-full sm:w-auto" :disabled="ranch.blocked || !!ranch.quote" @click="ranch.prepare('claimShineGift', { slot: entry.slot })">
                  <span class="i-fas-gift mr-1.5" aria-hidden="true" />领取闪耀礼包 × {{ entry.production.count }}
                </BaseButton>
              </div>
              <p v-else-if="entry.production.count && !entry.slot" class="mt-2 text-xs leading-relaxed">
                游戏未提供展示编号，保留产出，等下次读取时核对。
              </p>
            </section>
          </div>
        </section>
        <p v-if="quotaSpent" class="flex flex-wrap items-center gap-1.5 rounded-xl bg-slate-500/5 px-4 py-3 text-sm">
          <span class="i-carbon-time text-teal-700 dark:text-teal-300" aria-hidden="true" />
          <strong>本轮培育次数已用完</strong>
          <span class="opacity-75">{{ resetLabel }}（北京）恢复</span>
        </p>
        <div v-else-if="shine?.remaining" class="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <article v-for="row in shine.animals" :key="row.itemId" class="flex min-w-0 flex-col gap-3 rounded-2xl border border-slate-400/20 bg-white p-4 shadow-sm dark:bg-slate-800">
            <div class="flex flex-1 items-center gap-3">
              <img v-if="row.image" :src="row.image" alt="" class="h-14 w-14 shrink-0 rounded-2xl">
              <div class="min-w-0">
                <h4 class="font-semibold">闪耀{{ row.name }}幼崽</h4>
                <p class="mt-1 text-xs leading-relaxed tabular-nums">
                  <template v-if="row.source">
                    <span class="whitespace-nowrap">{{ row.source === '1008' ? '松果' : '点券' }} × {{ row.price }}</span> · <span class="whitespace-nowrap">金券 × {{ row.tickets }}</span>
                  </template>
                  <template v-else>本轮无可用次数</template>
                </p>
              </div>
            </div>
            <p v-if="row.missing?.length" class="text-sm font-medium text-amber-800 dark:text-amber-300">
              还差 <span v-for="(item, index) in row.missing" :key="item.name">{{ index ? '、' : '' }}{{ item.count }} {{ item.name }}</span>
            </p>
            <BaseButton variant="secondary" :disabled="ranch.blocked || !!ranch.quote || !row.affordable" @click="ranch.prepare('research', { animalId: row.animalId, source: row.source, allowCoupons: row.source === '1002' })">
              {{ row.affordable ? '核对培育费用' : row.source ? '材料不足' : '次数已用完' }}
            </BaseButton>
          </article>
        </div>
      </section>
      <template v-else-if="ranch.view === 'shop'">
        <div class="mb-3 flex gap-2">
          <BaseButton :disabled="ranch.blocked" @click="refresh('shop', '5')">
            幼崽
          </BaseButton><BaseButton :disabled="ranch.blocked" @click="refresh('shop', '6')">
            饲料
          </BaseButton>
        </div>
        <p v-if="!ranch.state.shop" class="text-sm text-gray-500">
          商店加载失败，请点击刷新重试。
        </p>
        <div v-else-if="ranch.state.shop.shopId === '5'" class="mb-3 flex flex-wrap items-center gap-2" role="group" aria-label="幼崽筛选">
          <button
            v-for="filter in cubFilters" :key="filter" type="button" class="rounded-full px-3 py-1.5 text-sm transition-colors"
            :aria-pressed="cubFilter === filter"
            :class="cubFilter === filter ? 'bg-emerald-700 text-white' : 'bg-gray-100 hover:bg-emerald-100 dark:bg-gray-800 dark:hover:bg-emerald-900'"
            @click="cubFilter = filter"
          >
            {{ filter }}
          </button>
          <span class="ml-auto text-xs text-gray-500 dark:text-gray-400" aria-live="polite">{{ visibleGoods.length }} 种</span>
        </div>
        <div v-if="cubProgress" aria-label="幼崽解锁进度" class="mb-3 rounded-xl bg-emerald-500/8 px-3.5 py-3 text-sm dark:bg-emerald-600/15">
          <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
            <strong class="inline-flex items-center gap-1.5 text-emerald-800 tabular-nums dark:text-emerald-200">
              <span class="i-fas-paw text-xs" aria-hidden="true" />已解锁 {{ cubProgress.unlocked }} / {{ cubProgress.total }} 种
            </strong>
            <span v-if="cubProgress.next" class="text-xs">牧场 {{ cubProgress.next.level }} 级解锁<strong class="ml-1">{{ cubProgress.next.name }}</strong></span>
            <span v-else class="text-xs">本期幼崽已全部解锁</span>
          </div>
          <div class="mt-2 h-1.5 overflow-hidden rounded-full bg-emerald-700/10 dark:bg-emerald-100/15" aria-hidden="true">
            <div class="h-full rounded-full bg-emerald-600 dark:bg-emerald-400" :style="{ width: 100 * cubProgress.unlocked / cubProgress.total + '%' }" />
          </div>
        </div>
        <p v-if="ranch.state.shop && !visibleGoods.length" class="py-4 text-center text-sm text-gray-500 dark:text-gray-400">
          {{ cubFilter === '可购买' ? '当前没有可购买的幼崽，请查看解锁条件与余额。' : '当前分类没有商品' }}
        </p>
        <div class="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          <article v-for="good in visibleGoods" :key="good.id" class="min-w-0 border border-gray-200 rounded-xl p-3 dark:border-gray-700">
            <div class="flex flex-wrap items-center gap-2">
              <h3 class="font-medium">
                {{ good.reward.name }} × {{ good.reward.count }}
              </h3>
              <span v-if="good.animal" class="ml-auto rounded-md bg-emerald-50 px-2 py-1 text-xs text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200">
                {{ good.animal.husbandry_type }}<template v-if="good.requiredLevel"> · {{ good.requiredLevel }} 级</template>
              </span>
            </div>
            <p v-if="good.animal && good.produce && good.product" class="mt-2 rounded-lg bg-gray-50 px-2 py-1.5 text-sm leading-relaxed dark:bg-gray-800">
              {{ good.produce.name }} × {{ good.produce.count }} / 轮 · 共 {{ good.animal.max_produce_count }} 轮<br>
              成熟收获 {{ good.product.name }} × {{ good.product.count }}
            </p>
            <p class="my-2 text-sm text-gray-500">
              {{ good.price ? `${good.price.name} × ${good.price.count} / 份` : '价格尚未确认' }} · {{ good.remaining === null ? '未设置限购' : `剩余 ${good.remaining} 份` }}
            </p>
            <div class="flex flex-wrap gap-2">
              <input v-model="quantities[`goods-${good.id}`]" class="ranch-quantity" type="number" min="1" :max="priceMax(good)" :aria-label="`${good.reward.name}购买数量`" placeholder="1">
              <BaseButton :disabled="ranch.blocked || priceMax(good) < 1" @click="quantities[`goods-${good.id}`] = String(priceMax(good))">
                最大
              </BaseButton>
              <BaseButton :disabled="ranch.blocked || amount(`goods-${good.id}`) > priceMax(good)" @click="ranch.prepare('buy', { shopId: ranch.shopId, goodsId: good.id, count: amount(`goods-${good.id}`) })">
                购买
              </BaseButton>
            </div>
            <p v-if="!good.available || priceMax(good) < 1" class="mt-2 text-xs text-gray-500">
              {{ good.remaining === '0' ? '本期限购已满' : !good.available ? '商店暂未开放购买' : '余额不足' }}
            </p>
          </article>
        </div>
      </template>
      <template v-else-if="ranch.view === 'mallGift'">
        <div class="flex flex-wrap items-center justify-between gap-3 border rounded-lg p-3 dark:border-gray-700">
          <div>
            <h3 class="font-medium">
              牧场每日礼包
            </h3>
            <p v-if="mallGift?.reward" class="mt-1 text-sm">
              {{ mallGift.reward.name }} × {{ mallGift.reward.count }}
            </p>
            <p class="mt-1 text-sm text-gray-500" role="status">
              {{ ranch.mallGiftLabel }}
            </p>
          </div>
          <BaseButton :disabled="ranch.blocked || !!ranch.quote || mallGift?.status !== 'ready'" @click="ranch.prepare('claimMallGift')">
            免费领取
          </BaseButton>
        </div>
      </template>
      <template v-else-if="ranch.view === 'tasks'">
        <BaseButton class="mb-3" :disabled="ranch.blocked || !ranch.state.tasks?.some((task: any) => task.canClaim)" @click="ranch.prepare('claimTasks', { all: true, double: false })">
          领取全部普通奖励
        </BaseButton>
        <p v-if="ranch.state.tasks?.length === 0" class="text-sm text-gray-500">
          当前没有牧场任务。
        </p>
        <article v-for="task in ranch.state.tasks || []" :key="task.id" class="ranch-objective mb-2 flex flex-wrap items-center gap-3 rounded-xl border border-gray-200 bg-white p-3.5 shadow-sm dark:border-gray-700 dark:bg-gray-900">
          <div class="min-w-0 flex-auto">
            <div class="flex flex-wrap items-center justify-between gap-1">
              <p class="font-semibold">
                {{ task.desc }}
              </p>
              <span class="text-sm tabular-nums" :class="task.unlocked && !task.claimed ? 'text-emerald-700 dark:text-emerald-300' : 'opacity-75'">
                {{ task.claimed ? '已领取' : !task.unlocked ? '未解锁' : task.progress + ' / ' + task.total }}
              </span>
            </div>
            <progress v-if="(task.ranchLevelTarget || task.upgradeFacilityLevel) && task.unlocked && !task.claimed" :aria-label="task.desc" class="mt-1.5 block h-1.5 w-full accent-[var(--theme-primary)]" :value="Number(task.progress)" :max="task.ranchLevelTarget || task.upgradeFacilityLevel" />
            <p v-if="task.rewards.length" class="mt-2 flex items-center gap-1.5 text-sm text-gray-600 dark:text-gray-300">
              <span aria-hidden="true" class="i-fas-gift shrink-0 text-amber-600 dark:text-amber-400" />
              {{ task.rewards.map((row: any) => `${row.name} × ${row.count}`).join('、') }}
            </p>
          </div>
          <BaseButton v-if="task.canClaim" :disabled="ranch.blocked" @click="ranch.prepare('claimTasks', { taskId: task.id, double: false })">
            领取
          </BaseButton>
          <BaseButton v-else-if="taskFacility(task)" variant="secondary" :disabled="ranch.loading || ranch.preparing || ranch.operating" @click="openFacility(task)">
            前往{{ taskFacility(task).name }}升级
          </BaseButton>
          <BaseButton v-else-if="task.id === '300006' && task.desc === '出售鸡蛋' && task.unlocked && !task.claimed" :disabled="ranch.blocked || !saleItems.some((row: any) => row.id === '1060001')" @click="ranch.prepare('sell', { taskId: task.id })">
            出售任务所需鸡蛋
          </BaseButton>
        </article>
      </template>
    </template>
    <p v-if="ranch.preparing" class="mt-3 text-sm text-gray-500" role="status">
      正在核对最新资格和费用…
    </p>
    <p v-if="ranch.operating" class="mt-3 text-sm text-gray-500" role="status">
      正在执行，请等待确认结果…
    </p>
    <ConfirmModal :show="!!ranch.quote" :title="ranch.quote?.label || '确认牧场操作'" :message="message" type="primary" :confirm-text="ranch.reviewNotice ? '重新核对' : '确认执行'" :loading="ranch.preparing" @confirm="executeQuote()" @close="ranch.closeQuote()" @cancel="ranch.closeQuote()" />
  </section>
</template>

<style scoped>
.ranch-panel {
  min-width: 0;
  overflow-wrap: anywhere;
}
.ranch-objective > div {
  flex-basis: 14rem;
}
.ranch-objective :deep(button) {
  flex: 1 0 auto;
}
@media (min-width: 640px) {
  .ranch-objective :deep(button) {
    flex-grow: 0;
  }
}
.ranch-card {
  transition: transform 0.18s ease, box-shadow 0.18s ease;
}
.ranch-card:hover {
  transform: translateY(-2px);
  box-shadow: 0 12px 26px -18px rgba(4, 120, 87, 0.55);
}
.ranch-tabs :deep(button) {
  flex: 1 1 auto;
}
.ranch-panel :deep(button),
.ranch-select,
.ranch-quantity {
  min-height: 44px;
}
.ranch-quantity {
  width: 72px;
  max-width: 100%;
  border: 1px solid var(--surface-border, #cbd5e1);
  border-radius: 8px;
  background: transparent;
  padding: 6px 8px;
}
.ranch-select {
  max-width: 100%;
  border: 1px solid var(--surface-border, #cbd5e1);
  border-radius: 8px;
  background: var(--surface-1, transparent);
  padding: 6px 8px;
}
.ranch-audit {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr));
  gap: 0.6rem;
  margin: 0.6rem 0;
}
.ranch-audit div {
  padding: 0.55rem 0.7rem;
  border-inline-start: 2px solid var(--theme-primary, #328266);
}
.ranch-audit dt {
  font-size: 0.75rem;
  opacity: 0.78;
}
.ranch-audit dd {
  margin: 0.2rem 0 0;
  font-variant-numeric: tabular-nums;
}
</style>
