import { computed, onBeforeUnmount, ref, watch } from 'vue'
import api from '@/api'
import { useAccountStore } from '@/stores/account'
import { useStatusStore } from '@/stores/status'

export const views = {
  tasks: '任务',
  menu: '菜品',
  events: '活动',
  friends: '好友',
  study: '偷师',
  staff: '员工',
}

type View = keyof typeof views
interface Item { id: string, name: string, count: string }
interface Row {
  label: string
  detail: string
  status?: string
  progress?: number
  total?: number
  rewards?: Item[]
  actionKey?: string
}
interface Action {
  key: string
  quoteId: string
  label: string
  detail: string
  kind: string
  cost: number
  manualOnly?: boolean
  tuitionMax?: number
}
interface Snapshot {
  view: View
  readAt: number
  sceneRecoveryRequired: boolean
  shopUnconfirmed?: boolean
  pendingChanged?: boolean
  profile?: { name: string, level: number, exp: number, orders: number, stock: number | null, sellOutAt: number } | null
  coins: number | null
  rows: Row[]
  actions: Action[]
  note: string
  friends?: { gid: string, name: string }[]
  friend?: string
  studyHost?: { gid: string, name: string }
}
interface Receipt {
  confirmed: boolean
  message: string
  rewards?: Item[]
  sceneRecoveryRequired?: boolean
}

export const groups = [
  { title: '经营任务', options: [['tasks', '领取达标任务奖励'], ['active', '领取活跃奖励'], ['clean', '打扫自家餐厅']] },
  { title: '限时活动', options: [['opening', '开业大吉'], ['pass', '爆单计划免费奖励'], ['reunion', '餐厅相聚']] },
  { title: '菜品管理', options: [['restock', '库存不超过两成时补餐'], ['research', '试配和研发新菜'], ['replace', '换上已掌握的高等级菜']] },
  { title: '好友互动', options: [['friendClean', '帮好友打扫'], ['mooch', '自动偷吃'], ['study', '偷师未学菜品'], ['recall', '收回偷师']] },
] as const

type Switch = (typeof groups)[number]['options'][number][0]
export const staffRoles = [['hireCook', '厨师'], ['hireServer', '服务员'], ['hireGuard', '安保']] as const
export type Policy = Record<Switch | 'enabled' | 'hire' | 'hireFriends' | 'moochRepeat' | 'moochBatch' | 'friendCleanStopNoExp', boolean> & {
  dailyCoins: number
  reserveCoins: number
  hireCook: number
  hireServer: number
  hireGuard: number
  hireMaxCoins: number
  hireHours: number
  studyTuition: boolean
  studyMaxCoins: number
}
interface Entry {
  day: string
  action: string
  label: string
  automatic: boolean
  paid: string
  coins: string
  xp: string
}
interface Summary extends Entry {
  confirmed: number
  checked: number
  reconciled: number
  rejected: number
}
interface Log extends Entry {
  at: number
  updatedAt: number
  status: 'confirmed' | 'reconciled' | 'rejected' | 'pending' | 'checked' | 'expired'
}
export interface RestaurantHistory {
  day: string
  entries: Summary[]
  recent: Log[]
  checks?: { view: View, label: string, at: number, message: string }[]
}
interface PendingItem {
  view?: 'tasks' | 'menu' | 'events'
  id: string
  at: number
  label: string
  cost: number
  costUnclear?: boolean
  canCheck: boolean
}
interface Automation {
  revision: string
  policy: Policy
  spent: number
  pending: number
  pendingItems?: PendingItem[]
  history?: RestaurantHistory
  tuitionHeld?: number
  tuitionItem?: PendingItem
  paymentBlocked?: boolean
  paymentPending?: boolean
  paymentHeldToday?: boolean
  moochUsed?: boolean
  moochPaused?: boolean
  friendCleanNoExp?: number
  friendCleanPaused?: boolean
  moochStop?: { at: number, message: string }
  last?: { message: string, at: number, confirmed: boolean }
  nextAt: number
}

const quoteLifetime = 90_000
const switches = groups.flatMap(group => group.options.map(([key]) => key))
const staffKeys = staffRoles.map(([key]) => key)
const authorizationFields: (keyof Policy)[] = ['hire', 'hireFriends', ...staffKeys, 'hireHours', 'hireMaxCoins', 'dailyCoins', 'reserveCoins']
const fields: (keyof Policy)[] = ['enabled', 'moochRepeat', 'moochBatch', 'friendCleanStopNoExp', ...switches, ...authorizationFields, 'studyTuition', 'studyMaxCoins']
const samePolicy = (policy: Policy, other?: Policy) => fields.every(key => other?.[key] === policy[key])
const validCoins = (n: number) => Number.isInteger(n) && n >= 0 && n <= 100_000_000
const validBudget = (p: Policy) => validCoins(p.dailyCoins) && validCoins(p.reserveCoins)
function validStaff(p: Policy) {
  return typeof p.hire === 'boolean' && typeof p.hireFriends === 'boolean'
    && validCoins(p.hireMaxCoins) && [6, 12, 24].includes(p.hireHours)
    && staffKeys.every(key => Number.isInteger(p[key]) && p[key] >= 0 && p[key] <= 20)
    && (!p.hire || staffKeys.some(key => p[key] > 0))
}
function validTuition(p: Policy) {
  return typeof p.studyTuition === 'boolean' && validCoins(p.studyMaxCoins) && (!p.studyTuition || p.studyMaxCoins > 0)
}
function validPolicy(p?: Policy): p is Policy {
  return !!p && validBudget(p) && validStaff(p) && validTuition(p) && typeof p.enabled === 'boolean'
    && typeof p.moochRepeat === 'boolean' && typeof p.moochBatch === 'boolean'
    && (!(p.moochRepeat || p.moochBatch) || p.mooch) && typeof p.friendCleanStopNoExp === 'boolean'
    && switches.every(key => typeof p[key] === 'boolean') && Object.keys(p).length === fields.length
}
function validRows(rows: Row[]) {
  return Array.isArray(rows) && rows.every(row => typeof row?.label === 'string' && (row.detail == null || typeof row.detail === 'string'))
}

function validShopSnapshot(snapshot: Snapshot) {
  if (!validRows(snapshot.rows) || !Array.isArray(snapshot.actions))
    return false
  if (snapshot.shopUnconfirmed === true) {
    return snapshot.profile === null && !snapshot.actions.length
      && (snapshot.view === 'tasks' || snapshot.view === 'events' || ((snapshot.view === 'menu' || snapshot.view === 'staff') && !snapshot.rows.length))
  }
  return (snapshot.shopUnconfirmed === undefined || snapshot.shopUnconfirmed === false)
    && !!snapshot.profile && Number.isSafeInteger(snapshot.profile.level) && snapshot.profile.level > 0
}

function validPending(items?: PendingItem[]) {
  if (items === undefined)
    return true
  return Array.isArray(items) && items.every(item => typeof item?.id === 'string' && item.id.length > 0
    && typeof item.label === 'string' && item.label.trim() && Number.isSafeInteger(item.cost) && item.cost >= 0 && Number.isSafeInteger(item.at)
    && (item.costUnclear === undefined || typeof item.costUnclear === 'boolean')
    && (item.view === undefined || (!item.costUnclear && !item.cost && ['menu', 'tasks', 'events'].includes(item.view)))
    && typeof item.canCheck === 'boolean') && new Set(items.map(item => item.id)).size === items.length
}

const validFriend = (gid: string) => typeof gid === 'string' && /^[1-9]\d{0,18}$/.test(gid)
function request(accountId: string) {
  return {
    headers: { 'x-account-id': accountId },
    errorFeedback: 'consumer' as const,
    timeout: 25_000,
  }
}
function message(value: unknown, fallback: string) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 240) : fallback
}

function failure(error: unknown, fallback: string) {
  return message((error as { response?: { data?: { error?: string } } })?.response?.data?.error, fallback)
}

const clock = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})
export function localTime(ms: number) {
  return Number.isSafeInteger(ms) && ms > 0 && ms <= 8.64e15 ? clock.format(ms) : '—'
}

// Each page owns its quotes. Reusing a quote after reselecting the same account
// is as unsafe as using a quote on a different account.
export function useRestaurant() {
  const account = useAccountStore()
  const status = useStatusStore()
  const accountId = computed(() => String(account.currentAccountId || ''))
  const online = computed(() => !!accountId.value && String(account.currentAccount?.id) === accountId.value
    && account.currentAccount?.running !== false && status.currentStatusReady
    && status.status?.connection?.connected === true && !status.error)
  const view = ref<View>('tasks')
  const friend = ref('')
  const visitors = computed(() => view.value === 'friends' || view.value === 'study')
  const state = ref<Snapshot>()
  const automation = ref<Automation>()
  const draft = ref<Policy>()
  watch(() => draft.value?.mooch, (enabled) => {
    if (!enabled && draft.value) {
      draft.value.moochRepeat = false
      draft.value.moochBatch = false
    }
  }, { flush: 'sync' })
  watch(() => draft.value?.hire, (enabled) => {
    const policy = draft.value
    if (enabled || !policy)
      return
    for (const key of staffKeys) {
      if (!Number.isInteger(policy[key]) || policy[key] < 0 || policy[key] > 20)
        policy[key] = 0
    }
    if (!validCoins(policy.hireMaxCoins))
      policy.hireMaxCoins = 0
  })
  watch(() => draft.value?.studyTuition, (enabled) => {
    if (!enabled && draft.value && !validCoins(draft.value.studyMaxCoins))
      draft.value.studyMaxCoins = 0
  })
  const quote = ref<Action>()
  const checkItem = ref<PendingItem>()
  const checked = ref('')
  const consent = ref<Policy>()
  const receipt = ref<Receipt>()
  const swapReceipt = ref<'pending' | 'reread'>()
  const loading = ref(false)
  const posting = ref(false)
  const loadingPolicy = ref(false)
  const saving = ref(false)
  const readError = ref('')
  const policyError = ref('')
  const saved = ref(false)
  const expired = ref(false)
  const dirty = computed(() => {
    const policy = automation.value?.policy
    return !!policy && !samePolicy(policy, draft.value)
  })
  const budgetValid = computed(() => !!draft.value && validBudget(draft.value))
  const staffValid = computed(() => !!draft.value && validStaff(draft.value))
  const tuitionValid = computed(() => !!draft.value && validTuition(draft.value))
  const busy = computed(() => posting.value || saving.value || !!quote.value || !!checkItem.value || !!consent.value)
  const policyReady = computed(() => online.value && !quote.value && !posting.value && !saving.value && !policyError.value && !loadingPolicy.value)
  const canCheck = computed(() => policyReady.value && !consent.value && !loading.value && !dirty.value)
  const canSave = computed(() => policyReady.value && !checkItem.value && dirty.value && budgetValid.value && staffValid.value && tuitionValid.value)
  const needsMoochConsent = computed(() => {
    const previous = automation.value?.policy
    return !!draft.value?.mooch && (!previous?.mooch || (draft.value.enabled && !previous.enabled))
  })
  const needsMoochRepeatConsent = computed(() =>
    !!draft.value?.moochRepeat && (!automation.value?.policy.moochRepeat || needsMoochConsent.value))
  const needsHireConsent = computed(() => {
    const previous = automation.value?.policy
    const next = draft.value
    return !!next?.hire && (!previous || (next.enabled && !previous.enabled)
      || authorizationFields.some(key => previous[key] !== next[key]))
  })
  const needsStudyConsent = computed(() => {
    const previous = automation.value?.policy
    const next = draft.value
    return !!next?.studyTuition && (!previous?.studyTuition || (next.enabled && !previous.enabled)
      || (next.study && !previous.study) || (next.recall && !previous.recall) || next.dailyCoins !== previous.dailyCoins
      || next.reserveCoins !== previous.reserveCoins || next.studyMaxCoins !== previous.studyMaxCoins)
  })
  const needsConsent = computed(() => needsMoochConsent.value || needsMoochRepeatConsent.value || needsHireConsent.value || needsStudyConsent.value)
  const actions = computed(() => {
    const available = new Map<string, Action>()
    if (!state.value || expired.value || state.value.sceneRecoveryRequired || (visitors.value && !friend.value))
      return available
    const ids = new Set<string>()
    for (const action of state.value.actions) {
      if (automation.value?.paymentBlocked && (action?.cost || action?.tuitionMax || action?.kind === 'hire'))
        continue
      if (!action?.key || !action.quoteId || !action.label || !action.detail || !validCoins(action.cost)
        || typeof action.quoteId !== 'string' || typeof action.label !== 'string' || typeof action.detail !== 'string') {
        continue
      }
      // A duplicate would make the confirmation ambiguous.
      if (available.has(action.key) || ids.has(action.quoteId))
        return new Map<string, Action>()
      available.set(action.key, action)
      ids.add(action.quoteId)
    }
    return available
  })
  const entries = computed(() => (state.value?.rows || []).map(row => ({
    ...row,
    action: row.actionKey ? actions.value.get(row.actionKey) : undefined,
  })))

  let epoch = 0
  let reads = 0
  let policies = 0
  let expiresAt = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  function expire() {
    expired.value = true
    if (!posting.value)
      quote.value = undefined
  }

  function clearSnapshot() {
    clearTimeout(timer)
    state.value = quote.value = undefined
    expired.value = false
    readError.value = ''
    expiresAt = 0
  }

  async function load(next: View = view.value, gid = '') {
    if (!online.value || busy.value || (gid && !validFriend(gid)))
      return
    const seq = ++reads
    const id = accountId.value
    const started = performance.now()
    view.value = next
    friend.value = gid
    clearSnapshot()
    loading.value = true
    try {
      const { data } = await api.get('/api/restaurant/state', {
        ...request(id),
        params: { view: next, ...(gid && { friend: gid }) },
      })
      if (seq !== reads)
        return
      const payload: Snapshot = data?.data
      const roster = visitors.value && !gid
      const host = payload?.studyHost
      if (!data?.ok || payload?.view !== next || (payload.friend || '') !== gid
        || (host !== undefined && (next !== 'study' || !gid || !host || !validFriend(host.gid)
          || host.gid === gid || typeof host.name !== 'string' || !host.name.trim()))
        || (roster
          ? !Array.isArray(payload.friends) || payload.friends.some(person => !validFriend(person?.gid) || typeof person.name !== 'string')
          : !validShopSnapshot(payload))) {
        readError.value = message(data?.error, '餐厅数据不完整，请刷新。')
        return
      }
      state.value = roster ? { ...payload, rows: [], actions: [] } : payload
      // The automatic check may have finished before this snapshot, or a
      // previous tab may have discarded the reply that cleared the receipt.
      const menu = next === 'menu' && !payload.shopUnconfirmed
      if (menu && swapReceipt.value === 'pending')
        swapReceipt.value = 'reread'
      const reviewed = automation.value?.pendingItems?.some(item => item.view === next)
      if (payload.pendingChanged === true || reviewed || (menu && (automation.value?.pending || loadingPolicy.value || swapReceipt.value)))
        void settings()
      if ((payload.actions?.length || host) && !payload.sceneRecoveryRequired) {
        // Start at dispatch so slow responses cannot extend the server quote.
        expiresAt = started + quoteLifetime
        timer = setTimeout(expire, Math.max(0, expiresAt - performance.now()))
      }
    }
    catch (error) {
      if (seq === reads)
        readError.value = failure(error, '读取餐厅失败，请刷新。')
    }
    finally {
      if (seq === reads)
        loading.value = false
    }
  }

  function currentItem(item: PendingItem) {
    return item === automation.value?.tuitionItem || automation.value?.pendingItems?.includes(item)
  }

  function reviewCheck(item: PendingItem) {
    if (!busy.value && canCheck.value && item.canCheck && currentItem(item))
      checkItem.value = item
  }

  async function settings(mode: 'read' | 'reload' | 'save' | 'check' | 'accept' = 'read') {
    const item = mode === 'check' ? checkItem.value : undefined
    const releasing = !!item && item === automation.value?.tuitionItem
    const save = mode === 'save' || mode === 'accept'
    if (mode === 'accept') {
      if (!consent.value || !samePolicy(consent.value, draft.value) || !needsConsent.value || !canSave.value)
        return
    }
    else if (mode === 'check') {
      if (!canCheck.value || !item?.canCheck || !currentItem(item))
        return
    }
    else if (!online.value || busy.value || (mode === 'save' && !canSave.value)) {
      return
    }
    if (mode === 'save' && needsConsent.value && draft.value) {
      consent.value = { ...draft.value }
      return
    }
    const seq = ++policies
    const id = accountId.value
    const path = '/api/restaurant/automation'
    policyError.value = ''
    loadingPolicy.value = true
    saving.value = save || !!item
    saved.value = false
    const fallback = item ? '核对结果未确认，请重新读取记录。' : saving.value ? '保存结果未确认，请重新读取设置后核对。' : '暂时读不到托管设置，请重试。'
    if (saving.value) {
      checked.value = ''
      // Changing settings invalidates every quote, even if the reply is lost.
      ++reads
      loading.value = false
      clearSnapshot()
    }
    try {
      const body = item
        ? { checkedReceiptId: item.id }
        : {
            policy: { ...draft.value },
            ...(mode === 'accept' && needsMoochConsent.value && { acceptMoochRisk: true }),
            ...(mode === 'accept' && needsMoochRepeatConsent.value && { acceptMoochRepeatRisk: true }),
            ...(mode === 'accept' && needsHireConsent.value && { acceptHireCost: true }),
            ...(mode === 'accept' && needsStudyConsent.value && { acceptStudyCost: true }),
          }
      const { data } = saving.value
        ? await api.post(path, { revision: automation.value!.revision, ...body }, request(id))
        : await api.get(path, request(id))
      if (seq !== policies)
        return
      const next: Automation = data?.data
      if (!data?.ok || !next?.revision || typeof next.revision !== 'string' || !validPolicy(next.policy)
        || !validPending(next.pendingItems) || (next.tuitionItem !== undefined && !validPending([next.tuitionItem]))
        || (releasing && (next.tuitionHeld || next.policy.studyTuition || !next.paymentBlocked))
        || (save && !samePolicy(next.policy, draft.value))
        || (item && (next.policy.enabled || next.tuitionItem?.id === item.id || next.pendingItems?.some(entry => entry.id === item.id)))) {
        policyError.value = message(data?.error, fallback)
        return
      }
      // An external edit must never silently rebase a draft onto its revision.
      if (mode === 'read' && dirty.value) {
        if (next.revision !== automation.value?.revision) {
          policyError.value = '托管设置已在其他页面变更，请核对并重新读取。'
          return
        }
      }
      else {
        draft.value = { ...next.policy }
      }
      automation.value = next
      saved.value = save
      if (item) {
        // Keep unresolved receipts and recovery warnings. Earlier confirmed
        // payments belong in history, not beside a new manual acknowledgement.
        if (receipt.value?.confirmed && !receipt.value.sceneRecoveryRequired)
          receipt.value = undefined
        checked.value = releasing
          ? '学费预留已结束，未提交结算或记入支出。餐厅托管和付费偷师已关闭，今天暂停付费。'
          : `已核对「${item.label}」，餐厅总托管已关闭。额度未退还，冷却期仍生效。再次操作前请手动核实。`
      }
      else if (next.policy.enabled) {
        checked.value = ''
      }
    }
    catch (error) {
      if (seq === policies)
        policyError.value = failure(error, fallback)
    }
    finally {
      if (seq === policies) {
        loadingPolicy.value = saving.value = false
        checkItem.value = undefined
        consent.value = undefined
      }
    }
    if (seq === policies && (saved.value || item))
      void load(view.value)
  }

  function refresh() {
    if (busy.value)
      return
    void load(view.value, friend.value)
    void settings()
  }

  function review(action: Action) {
    if (!online.value || busy.value || actions.value.get(action.key) !== action)
      return
    if (performance.now() >= expiresAt) {
      expire()
      return
    }
    quote.value = action
  }

  async function operate() {
    const selected = quote.value
    if (!selected || posting.value || saving.value || !online.value)
      return
    if (performance.now() >= expiresAt || actions.value.get(selected.key)?.quoteId !== selected.quoteId) {
      expire()
      return
    }
    const owner = epoch
    checked.value = ''
    posting.value = true
    clearTimeout(timer)
    const unknown = '操作结果未确认，请刷新并核对游戏记录。'
    try {
      const { data } = await api.post('/api/restaurant/operate', { quoteId: selected.quoteId }, request(accountId.value))
      if (owner !== epoch)
        return
      const result: Receipt = data?.data
      receipt.value = data?.ok && typeof result?.confirmed === 'boolean' && result.message
        ? result
        : { confirmed: false, message: message(data?.error, unknown) }
    }
    catch (error) {
      if (owner === epoch)
        receipt.value = { confirmed: false, message: failure(error, unknown) }
    }
    finally {
      if (owner === epoch) {
        posting.value = false
        clearSnapshot()
      }
    }
    if (owner !== epoch)
      return
    swapReceipt.value = selected.kind === 'replace' && selected.cost === 0 && receipt.value?.confirmed === false
      ? 'pending'
      : undefined
    void settings()
    if (receipt.value?.confirmed && !receipt.value.sceneRecoveryRequired) {
      // Refresh the roster only. A read of a selected friend enters their scene.
      void load(view.value)
    }
    else {
      friend.value = ''
    }
  }

  function reset() {
    epoch++
    reads++
    policies++
    clearSnapshot()
    loading.value = loadingPolicy.value = saving.value = posting.value = saved.value = false
    readError.value = policyError.value = friend.value = checked.value = ''
    swapReceipt.value = undefined
    receipt.value = automation.value = draft.value = checkItem.value = undefined
    consent.value = undefined
    view.value = 'tasks'
  }
  watch([accountId, online, () => account.currentAccount?.gid], () => {
    reset()
    if (online.value)
      refresh()
  }, { immediate: true, flush: 'sync' })
  onBeforeUnmount(reset)

  return {
    accountId,
    online,
    view,
    visitors,
    friend,
    state,
    automation,
    draft,
    quote,
    receipt,
    swapReceipt,
    entries,
    busy,
    loading,
    saving,
    posting,
    saved,
    loadingPolicy,
    readError,
    policyError,
    budgetValid,
    canSave,
    canCheck,
    checkItem,
    checked,
    consent,
    staffValid,
    tuitionValid,
    needsStudyConsent,
    needsHireConsent,
    needsMoochConsent,
    needsMoochRepeatConsent,
    reviewCheck,
    dirty,
    expired,
    load,
    refresh,
    settings,
    review,
    operate,
  }
}
