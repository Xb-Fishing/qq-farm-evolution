<script setup lang="ts">
import type { TravelContact, TravelOffer, TravelPartyState } from '@/components/activity/TravelParty.vue'
import type { Book, CardReview } from '@/components/activity/TravelPostcards.vue'
import type { TravelProgress } from '@/components/activity/TravelRewards.vue'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import TravelAtlas from '@/components/activity/TravelAtlas.vue'
import TravelLandscape from '@/components/activity/TravelLandscape.vue'
import TravelParty from '@/components/activity/TravelParty.vue'
import TravelPostcards from '@/components/activity/TravelPostcards.vue'
import TravelRewards from '@/components/activity/TravelRewards.vue'
import ConfirmModal from '@/components/ConfirmModal.vue'
import AutomationSections from '@/components/ui/AutomationSections.vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseSwitch from '@/components/ui/BaseSwitch.vue'
import { useGamePanel } from '@/composables/useGamePanel'
import { formatDuration } from '@/utils/duration'

interface Supply { id: number, name: string, count: number }
interface FoodCatalogEntry { id: number, name: string, goldSupply: boolean }
interface Food extends Supply, FoodCatalogEntry { destination: string, unlocked: boolean, order?: { goods: number, price: number, remaining: number } | null }
interface Dog { id: number, name: string, skill: string, state: 'idle' | 'rest' | 'guard' | 'away' | 'unknown', rest: number }
interface Reward { name: string, count: string }
interface DiaryReceipt { ref: string, kind: 'letter' | 'settle', at: number, rewards: Reward[] }
interface DiaryPage { entries: Diary[], otherReceipts?: DiaryReceipt[], notice?: string, next?: string }
interface Diary {
  title: string
  place: string
  dog: string
  companion: string
  companionPlace?: string
  events?: string[]
  weather: string
  date: string
  created: number
  body: string
  rewards: Reward[]
  receipts?: DiaryReceipt[]
}
interface Travel {
  stage: 'home' | 'preparing' | 'traveling' | 'settle' | 'returning'
  preparedAt: number
  pendingRewards: Reward[]
  plan: { action?: string, reason: string, city?: string, dogId?: number, foodId?: number, toyId?: number }
  progress: TravelProgress
  invitationWait?: { until: number, next: number }
  dailyQuiet?: boolean
  pendingTrip?: boolean
  awaitingSupply?: boolean
  unread?: Partial<Record<'trip' | 'diary' | 'atlas' | 'party', boolean>>
  start: number
  end: number
  now: number
  stamp: string
  supplyStamp?: string
  joinStamp?: string
  level: number
  exp: string
  travelingName: string
  dogs: Dog[]
  guard?: { current: number, seconds: number | null, known: boolean, available: number[] }
  guardMessage?: string
  guardChanging?: boolean
  guardDispatch?: boolean
  foods: Food[]
  toys: Supply[]
  companions: string[]
  luggage: Reward[]
  stops: { name: string }[]
  letters: { key: string, created: number, ready: boolean, dog: string, rewards: Reward[] }[]
  reviews: string[]
  recent: { message: string, rewards: Reward[], source?: 'auto' | 'manual' } | null
  canClaim: boolean
  canStart: boolean
  starter: boolean
  starterItems: Reward[]
  canInitial: boolean
  canBuy: boolean
  canSettle: boolean
  guardKnown: boolean
}
const props = defineProps<{ accountId: string, showRoster?: boolean }>()
const controls = [
  { key: 'autoInvite', label: '自动邀请好友' },
  { key: 'autoJoin', label: '优先接受同游邀请' },
  { key: 'autoReceive', label: '自动收取赠卡' },
  { key: 'autoGive', label: '赠送多余卡并回应求卡' },
  { key: 'autoAsk', label: '向有多余卡的好友求卡' },
  { key: 'autoDecline', label: '谢绝没有多余卡的请求' },
  { key: 'autoMark', label: '新卡自动标为已读' },
] as const
const extras = { quietTravel: false, quietGuard: false, quietBuy: false, joinWaitMinutes: 0, autoInvite: false, autoJoin: false, buyJoinFood: false, buyForBetterRoute: false, autoReceive: false, autoGive: false, autoAsk: false, autoDecline: false, autoMark: false, dailyFragments: 0 }
type ExtraPolicy = typeof extras
interface Policy extends ExtraPolicy {
  inviteList?: string[] | null
  joinList?: string[] | null
  foodPriority?: number[]
  buyFoodIds?: number[]
  smart: boolean
  smartCount: number
  smartToyId: number | 'auto'
  dailyGold: number
  autoClaim: boolean
  autoRewards: boolean
  autoDepart: boolean
  dogId: number
  dogPriority?: number[]
  guardPriority?: number[]
  travelFirst?: boolean
  rotateGuard?: boolean
  foodId: number
  toyId: number
  count: number
}
interface Panel {
  policyRecovered?: boolean
  goldLocked?: boolean
  goldConflict?: boolean
  goldRecovered?: boolean
  fragmentsSpent?: number
  spent: number
  confirmedGold?: number | null
  legacyGold?: number
  goldDay?: string
  revision: string
  policy: Policy
  travel?: Travel
  foodCatalog?: FoodCatalogEntry[]
  message?: string
  notice?: string
  unavailable?: boolean
  failed?: boolean
  pending?: boolean
}
const { data, busy, error, message, request } = useGamePanel<Panel>(props.accountId, '/api/activity/pet-travel')
const state = computed(() => data.value?.travel)
const foodCatalog = computed(() => state.value?.foods ?? data.value?.foodCatalog ?? [])
const goldFoods = computed(() => foodCatalog.value.filter(row => row.goldSupply))
const tabs = [
  { key: 'trip', label: '行程与行囊', icon: 'i-carbon-map' },
  { key: 'party', label: '好友同游', icon: 'i-carbon-user-multiple' },
  { key: 'book', label: '明信片', icon: 'i-carbon-image' },
  { key: 'atlas', label: '探索地图', icon: 'i-carbon-location' },
  { key: 'diary', label: '游历日记', icon: 'i-carbon-book' },
  { key: 'policy', label: '托管设置', icon: 'i-carbon-settings' },
] as const
type Tab = typeof tabs[number]['key']
const tab = ref<Tab>('trip')
const viewed = ref<Partial<Record<Tab, boolean>>>({ trip: true })
function unseen(key: Tab) {
  if (key === 'book' || key === 'policy')
    return false
  return state.value?.unread?.[key] && !viewed.value[key]
}
const policy = ref<Policy>({ ...extras, smart: false, smartCount: 1, smartToyId: 'auto', dailyGold: 60000, autoClaim: false, autoRewards: false, autoDepart: false, dogId: 0, foodId: 0, toyId: 0, count: 1 })
const goldPresets = [0, 60000, 200000, 500000, 1000000]
const goldRemaining = computed(() => data.value?.policy.smart ? Math.max(0, data.value.policy.dailyGold - data.value.spent) : 0)
const pendingGold = computed(() => {
  const panel = data.value
  if (!panel || (panel.confirmedGold == null && !panel.legacyGold))
    return 0
  return Math.max(0, panel.spent - (panel.legacyGold ?? 0) - (panel.confirmedGold ?? 0))
})
const stale = ref(false)
const awaitingReceipt = ref(false)
const manual = ref(false)
type Review = { title: string, text: string, body: object, path: string }
const requestReview = ref<(Review & { returnFocus: HTMLElement | null }) | null>(null)
const reviewSubmitting = ref(false)
const diaries = ref<Diary[] | null>(null)
const otherReceipts = ref<DiaryReceipt[]>([])
const readCursors = new Set<string>()
const diaryNotice = ref('')
const dogId = ref(0)
const foodId = ref(0)
const toyId = ref(0)
const count = ref(1)
const clock = ref(0)
const synced = ref(0)
const lastAutomaticRead = ref(0)
let timer: ReturnType<typeof setInterval> | undefined
const dog = computed(() => state.value?.dogs.find(row => row.id === dogId.value))
const food = computed(() => state.value?.foods.find(row => row.id === foodId.value))
const toy = computed(() => state.value?.toys.find(row => row.id === toyId.value))
const startReady = computed(() => !stale.value && state.value?.canStart && dog.value?.state === 'idle' && food.value
  && food.value.unlocked && count.value <= food.value.count && (!toyId.value || (toy.value?.count || 0) > 0))
const now = computed(() => (state.value?.now || 0) + Math.max(0, Math.floor((clock.value - synced.value) / 1000)))
const invitationWait = computed(() => state.value?.invitationWait)
const invitationLeft = computed(() => Math.max(0, (invitationWait.value?.until || 0) - now.value))
const joinPresets = [0, 3, 5, 10, 30]
const left = computed(() => Math.max(0, (state.value?.end || 0) - now.value))
const stageNames = { home: '在家', preparing: '准备出发', traveling: '游历中', settle: '待结算', returning: '归家中' }
const dogStates = { idle: '空闲', rest: '休息中', guard: '守卫中', away: '游历中', unknown: '状态未知' }
const fixedDog = computed(() => !policy.value.smart && policy.value.autoDepart && !!policy.value.dogId)
const guardChanging = computed(() => state.value?.guardChanging || state.value?.reviews.includes('守卫换岗'))
const currentGuard = computed(() => {
  const trip = state.value
  if (!trip?.guard?.known || !trip.guard.current) return
  return trip.dogs.find(dog => dog.id === trip.guard?.current && dog.state === 'guard')
})
const protectionLeft = computed(() => {
  const trip = state.value
  return trip ? Math.max(0, (trip.guard?.seconds ?? 0) - Math.max(0, now.value - trip.now)) : 0
})
const bonusGuards = computed(() => [90031, 90021].filter(id => state.value?.dogs.some(dog => dog.id === id)))
const guardBenefits = (id: number) => id === 90031 ? '比熊润田 · 作物有机会变异' : id === 90021 ? '洛克联动 · 有机会掉落金色礼包' : ''
function useBonusGuards() {
  if (!bonusGuards.value.length) return
  policy.value.guardPriority = [...bonusGuards.value]
  policy.value.rotateGuard = true
}
function switchRotation(enabled: boolean) {
  policy.value.rotateGuard = enabled
  if (!enabled) delete policy.value.travelFirst
}
function clearGuards() {
  policy.value.guardPriority = []
  delete policy.value.travelFirst
}
const guardPriority = computed(() => policy.value.guardPriority || [])
const guardRanked = computed(() => guardPriority.value.map(id => ({ id, dog: state.value?.dogs.find(row => row.id === id) })))
const guardChoices = computed(() => state.value?.dogs.filter(row => !guardPriority.value.includes(row.id)) || [])
function addGuard(id: number) {
  if (guardPriority.value.length >= 32 || guardPriority.value.includes(id)) return
  policy.value.guardPriority = [...guardPriority.value, id]
  policy.value.rotateGuard = true
}
function moveGuard(index: number, step: -1 | 0 | 1) {
  const draft = [...guardPriority.value]
  const [id] = draft.splice(index, 1)
  if (step && id !== undefined)
    draft.splice(index + step, 0, id)
  policy.value.guardPriority = draft
  if (!draft.length) delete policy.value.travelFirst
}

const priority = computed(() => policy.value.dogPriority || [])
const orderControls = [{ name: '上移', step: -1 }, { name: '下移', step: 1 }, { name: '移除', step: 0 }] as const
const ranked = computed(() => priority.value.map(id => ({ id, dog: state.value?.dogs.find(row => row.id === id) })))
const unranked = computed(() => state.value?.dogs.filter(row => !priority.value.includes(row.id)) || [])
function moveDog(index: number, step: -1 | 0 | 1) {
  const draft = [...priority.value]
  const [id] = draft.splice(index, 1)
  if (step && id !== undefined)
    draft.splice(index + step, 0, id)
  policy.value.dogPriority = draft
}

function foodNames(ids: number[], separator = '、') {
  return ids.map(id => foodCatalog.value.find(row => row.id === id)?.name ?? String(id)).join(separator)
}
function stockStatus(id: number) {
  const row = state.value?.foods.find(food => food.id === id)
  return !row ? '库存待核对' : !row.unlocked ? '未解锁' : !row.count ? '缺货' : `库存 ${row.count} 份`
}
function addFood(event: Event) {
  const select = event.target as HTMLSelectElement
  const id = Number(select.value)
  const priority = policy.value.foodPriority ?? []
  if (id && !priority.includes(id))
    policy.value.foodPriority = [...priority, id]
  select.value = ''
}
function moveFood(index: number, offset: number) {
  const list = [...(policy.value.foodPriority ?? [])]
  const id = list[index]
  const next = index + offset
  if (id !== undefined && next >= 0 && next < list.length) {
    list.splice(index, 1)
    list.splice(next, 0, id)
    policy.value.foodPriority = list
  }
}
function toggleGoldFood(id: number) {
  const selected = policy.value.buyFoodIds ?? goldFoods.value.map(row => row.id)
  policy.value.buyFoodIds = selected.includes(id) ? selected.filter(food => food !== id) : [...selected, id]
}
function goldText(selected: Policy) {
  const names = selected.buyFoodIds === undefined
    ? foodNames(goldFoods.value.map(row => row.id)) || '按行囊的有效金币报价'
    : foodNames(selected.buyFoodIds) || '空名单'
  const stockOnly = selected.dailyGold === 0 || selected.buyFoodIds?.length === 0
  const route = selected.buyForBetterRoute ? '非静默时段没有可用的优先库存时，即使有其他现货，也允许按现价为评分更高的路线补足本趟缺少的份数。' : '没有可用现货时才补购。'
  return `每天最多花费 ${amount(selected.dailyGold)} 金币。允许补购：${names}。${stockOnly ? '仅用现有库存，不补购。' : route}`
}

const party = ref<TravelPartyState | null>(null)
const contactFilters = [
  { key: 'inviteList', label: '自动邀请', flag: 'autoInvite' },
  { key: 'joinList', label: '自动接受', flag: 'autoJoin' },
] as const
const searchContact = ref('')
const contactOptions = computed(() => (party.value?.friends || [])
  .filter(row => row.key && row.name.toLowerCase().includes(searchContact.value.trim().toLowerCase())))
function toggleContact(field: 'inviteList' | 'joinList', key: string) {
  const selected = policy.value[field] || []
  policy.value[field] = selected.includes(key) ? selected.filter(item => item !== key) : [...selected, key]
}
const book = ref<Book | null>(null)
const diaryCursor = ref<string | null>(null)
type SocialTab = 'party' | 'book'
async function readExtra(key: SocialTab, card = 0) {
  if (busy.value || requestReview.value || state.value?.starter || !state.value)
    return
  if (key === 'party') {
    const result = await request<TravelPartyState>('/friends')
    party.value = result && Array.isArray(result.friends) && Array.isArray(result.incoming) ? result : null
    if (result && !party.value)
      error.value = '好友信息不完整，请刷新。'
    if (party.value && !party.value.failed)
      viewed.value.party = true
  }
  else {
    const result = await request<Book>(card ? `/cards?card=${card}` : '/cards')
    book.value = result && Array.isArray(result.inventory) && Array.isArray(result.peers) && Array.isArray(result.mail) ? result : null
    if (result && !book.value)
      error.value = '图册内容不完整，请刷新。'
  }
}
function receiptText(row: DiaryReceipt) {
  return `${row.kind === 'settle' ? '归家结算' : '来信领奖'} · ${timeOf(row.at)} · ${rewardText(row.rewards)}`
}
async function readDiaries(cursor?: string) {
  if (busy.value || requestReview.value || data.value?.unavailable || state.value?.starter)
    return
  if (!cursor) {
    readCursors.clear()
    diaryCursor.value = null
    diaries.value = null
    diaryNotice.value = ''
    otherReceipts.value = []
  }
  const result = await request<DiaryPage>(cursor ? `/diaries?cursor=${encodeURIComponent(cursor)}` : '/diaries')
  if (!result)
    return
  const valid = (rows?: DiaryReceipt[]) => rows === undefined || (Array.isArray(rows) && rows.every(row =>
    row?.ref && ['letter', 'settle'].includes(row.kind) && Number.isSafeInteger(row.at)
    && Array.isArray(row.rewards) && row.rewards.length && row.rewards.every(item => item?.name && item.count)))
  if (!Array.isArray(result.entries) || !result.entries.every(row => row && typeof row === 'object' && valid(row.receipts))
    || !valid(result.otherReceipts)) {
    error.value = '日记内容不完整，请稍后重新查看。'
    return
  }
  const linked = new Set((diaries.value || []).flatMap(row => row.receipts?.map(item => item.ref) || []))
  const entries = result.entries.map(entry => ({ ...entry, receipts: entry.receipts?.filter((row) => {
    if (linked.has(row.ref))
      return false
    linked.add(row.ref)
    return true
  }) }))
  diaries.value = [...(diaries.value || []), ...entries]
  otherReceipts.value = (cursor ? otherReceipts.value : result.otherReceipts || []).filter(row => !linked.has(row.ref))
  if (cursor)
    readCursors.add(cursor)
  diaryCursor.value = result.next && !readCursors.has(result.next) ? result.next : null
  diaryNotice.value = result.notice || ''
  if (!result.notice)
    viewed.value.diary = true
}
function openReview(review: Review) {
  // Opening the review disables its form, so capture the opener first.
  const active = typeof document === 'undefined' ? null : document.activeElement
  const returnFocus = typeof HTMLElement !== 'undefined' && active instanceof HTMLElement ? active : null
  requestReview.value = { ...review, returnFocus }
}

function reviewExtra(review: CardReview) {
  if (!state.value || stale.value || busy.value || requestReview.value)
    return
  openReview({ ...review, path: '/action', body: { ...review.body, stamp: state.value.stamp } })
}
function invite(person: TravelContact) {
  reviewExtra({ title: '邀请好友同游', text: `向 ${person.name} 发出本次行程的同游邀请。仅在好友接受后才会结伴。`, body: { action: 'invite', ref: person.ref } })
}
function join(offer: TravelOffer) {
  const trip = state.value
  if (!trip || stale.value || busy.value || requestReview.value)
    return
  if (!trip.canStart || !offer.available || !offer.ref || offer.ends <= now.value + 15 || dog.value?.state !== 'idle') {
    error.value = '请确认邀请仍然有效，并在行囊中选择空闲宠物。'
    return
  }
  openReview({
    title: '接受邀请并出发',
    text: `派${dog.value.name}与 ${offer.name} 同游，邀请时长 ${(offer.minutes ?? offer.count * 240) / 60} 小时。无需食物和玩具，不会购买补给。`,
    path: '/action',
    body: { action: 'start', partner: offer.ref, dogId: dog.value.id, stamp: trip.joinStamp || trip.stamp },
  })
}
function useFood(id: number) {
  foodId.value = id
  count.value = 1
  manual.value = true
  tab.value = 'trip'
  message.value = '已选好食物，可在行囊中调整宠物、玩具和份数。'
}
function setSocialControl(key: typeof controls[number]['key'], enabled = false) {
  const draft = policy.value
  draft[key] = enabled
  if (key === 'autoJoin') {
    draft.buyJoinFood = false
    if (enabled && !draft.joinWaitMinutes)
      draft.joinWaitMinutes = 5
  }
}
const allowQuietGuard = computed(() => policy.value.quietTravel && (policy.value.smart || policy.value.autoDepart) && !!policy.value.rotateGuard)
const allowQuietBuy = computed(() => policy.value.quietTravel && policy.value.smart && policy.value.dailyGold > 0 && policy.value.buyFoodIds?.length !== 0)
watch([allowQuietGuard, allowQuietBuy], ([guard, buy]) => {
  if (!guard)
    policy.value.quietGuard = false
  if (!buy)
    policy.value.quietBuy = false
})
function changeQuiet(key: 'quietTravel' | 'quietGuard' | 'quietBuy', enabled = false) {
  const saved = data.value
  if (!saved || stale.value || busy.value || requestReview.value)
    return
  if (!enabled && saved.policy[key]) {
    const off = key === 'quietTravel' ? { quietTravel: false, quietGuard: false, quietBuy: false } : { [key]: false }
    void submit('/policy', {
      policy: { ...saved.policy, ...off },
      revision: saved.revision,
    }, { ...policy.value, ...off })
    return
  }
  policy.value[key] = enabled
}
function quietText(value: Policy, locked = false) {
  if (!value.quietTravel || !(value.smart || value.autoDepart || value.autoClaim))
    return ''
  if (!value.quietGuard && !value.quietBuy)
    return '每日静默时段只处理已开启的个人行程，不互动、不换岗、不补购。'
  const guard = value.quietGuard ? '有宠物接班时允许换岗，不撤岗' : '不换岗'
  const buy = value.quietBuy && !locked ? `库存不足时允许金币补购本趟缺量，与日间共用每日 ${amount(value.dailyGold)} 金币上限` : '不补购'
  return `每日静默时段只处理已开启的个人行程，不互动。${guard}。${buy}。`
}
function timingText(value: Policy) {
  const wait = value.autoJoin && (value.smart || value.autoDepart) && value.joinList?.length !== 0 && value.joinWaitMinutes
    ? '出发前最多等 ' + value.joinWaitMinutes + ' 分钟，未等到合适邀请就单独出发。' : ''
  return wait + quietText(value)
}
function socialText(value: Policy) {
  const enabled = controls.filter(row => value[row.key]).map(row => row.label)
  const limits = contactFilters.filter(row => value[row.flag] && value[row.key] != null)
    .map(row => `${row.label}仅限所选 ${value[row.key]?.length} 位好友。`)
    .join('')
  const cost = value.dailyFragments ? `每天最多使用 ${amount(value.dailyFragments)} 枚碎片解锁缺卡。` : ''
  const join = value.autoJoin ? '接受邀请只派出宠物，不携带食物或玩具，不购买补给。' : ''
  return enabled.length ? `将启用${enabled.join('、')}。${limits}${join}${value.autoGive ? '只送多余卡，每种至少保留一张。' : ''}${cost}` : cost
}
function checkBudget(value: Policy) {
  if (!Number.isInteger(value.joinWaitMinutes) || value.joinWaitMinutes < 0 || value.joinWaitMinutes > 30) {
    error.value = '同游等待时间应为 0 至 30 分钟之间的整数。'
    return false
  }
  if (value.smart && (!Number.isInteger(value.dailyGold) || value.dailyGold < 0 || value.dailyGold > 1000000)) {
    error.value = '每日金币补给上限应为 0 至 100 万之间的整数。'
    return false
  }
  if (Number.isInteger(value.dailyFragments) && value.dailyFragments >= 0 && value.dailyFragments <= 1000000)
    return true
  error.value = '每日碎片上限应为 0 至 100 万之间的整数。'
  return false
}
function oneTouch() {
  if (!policy.value.autoJoin)
    setSocialControl('autoJoin', true)
  Object.assign(policy.value, { autoInvite: true, autoReceive: true, autoGive: true, autoAsk: true })
}

function guardReview(dog: Dog) {
  const current = state.value
  if (!current?.guard?.available.includes(dog.id) || busy.value || guardChanging.value || stale.value || requestReview.value) return
  openReview({
    title: '安排' + dog.name + '看家',
    text: '将直接替换当前守卫，不消耗宠物卡或狗粮。'
      + (dog.state === 'rest' ? '休息中的宠物也能看家，休息结束后才可出游。' : '')
      + (data.value?.policy.rotateGuard && data.value.policy.guardPriority?.length ? '自动换岗仍按已保存的看家顺序执行。' : ''),
    body: { stamp: current.stamp, action: 'guard', dogId: dog.id },
    path: '/action',
  })
}
function guardPlan(value: Policy) {
  if (!value.rotateGuard) return '保留守卫犬。'
  if (!value.guardPriority?.length) return '空闲或休息中的宠物可接班，原守卫满足出行条件后才能出游。'
  const names = value.guardPriority.map(id => state.value?.dogs.find(d => d.id === id)?.name || '暂不可用的宠物')
  const order = '看家顺序为' + names.join(' → ') + '。'
  return order + (value.travelFirst
    ? '出游优先。行囊就绪后，指定的守卫可以出游。如无可接班的名单宠物，可能整趟无人看家。出发失败或宠物归来时会按名单恢复看家。'
    : '优先安排第一只可上岗的宠物，优先级高于出游排序。')
}
function dogStatus(row: Dog) {
  return row.state === 'rest' && row.rest > now.value ? `休息 ${formatDuration(row.rest - now.value)}` : dogStates[row.state]
}
function rewardText(rows?: Reward[]) {
  return Array.isArray(rows) ? rows.map(item => `${item.name || '未知物品'} × ${item.count ?? '待核对'}`).join('、') : ''
}
function amount(value?: number) {
  return value == null || !Number.isFinite(value) ? '待核对' : Number(value).toLocaleString('zh-CN')
}
function timeOf(sec: number) {
  return sec ? new Date(sec * 1000).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : ''
}
// A transient panel notice is cached for 15 seconds. Recheck only the
// visible trip and policy tabs, without re-submitting the saved policy.
let rechecks = 0
const savedDraft = ref('')
const policyGroup = ref('journey')
const hasPolicyChanges = computed(() => JSON.stringify(policy.value) !== savedDraft.value)
const supplySummary = computed(() => {
  const p = policy.value
  if (!p.smart || !p.dailyGold || p.buyFoodIds?.length === 0)
    return '只用库存'
  return `每日最多 ${amount(p.dailyGold)} 金币${p.buyForBetterRoute ? ' · 允许为更优路线补差' : ''}`
})
const policyGroups = computed(() => {
  const p = policy.value
  const selected = controls.filter(row => p[row.key]).length
  return [
    { key: 'journey', label: '出行', icon: 'i-carbon-map', detail: p.smart ? '智能托管' : '行程与奖励' },
    { key: 'guard', label: '看家', icon: 'i-carbon-security', detail: p.rotateGuard ? '自动换岗' : '守卫优先级' },
    { key: 'social', label: '同游', icon: 'i-carbon-user-multiple', detail: `互助与赠卡 · ${selected}/${controls.length}` },
    { key: 'supplies', label: '补给', icon: 'i-carbon-shopping-bag', detail: supplySummary.value },
  ]
})

const awaitingRead = computed(() => {
  if (stale.value || data.value?.unavailable) return false
  const trip = state.value
  if (!trip) return !!data.value?.notice
  return !trip.dailyQuiet && (guardChanging.value || trip.guardDispatch || (data.value?.policy.rotateGuard && trip.plan?.action === 'guard'))
})
function resetDraft(value: Policy) {
  policy.value = { ...extras, ...value, smartCount: value.smartCount ?? 1, smartToyId: value.smartToyId ?? 'auto', autoRewards: value.autoRewards === true }
  savedDraft.value = JSON.stringify(policy.value)
}
function apply(value: Panel, resetPolicy = false) {
  const current = value.travel
  if (!value.policy || !value.revision || typeof value.policy.smart !== 'boolean'
    || (!current && !value.notice && !value.unavailable)
    || (current && (!current.stamp || !Number.isSafeInteger(current.now) || current.now <= 0
      || ![current.dogs, current.foods, current.toys, current.reviews, current.letters, current.stops, current.companions, current.luggage, current.starterItems]
        .every(rows => Array.isArray(rows) && rows.every(row => row != null))))) {
    error.value = '行程状态不完整，请稍后刷新。'
    stale.value = true
    return
  }
  for (const currentTab of ['trip', 'diary', 'atlas', 'party'] as const) {
    if (!current?.unread?.[currentTab])
      delete viewed.value[currentTab]
  }
  stale.value = false
  awaitingReceipt.value = value.pending === true
  if (resetPolicy || data.value?.revision !== value.revision)
    resetDraft(value.policy)
  const firstTrip = !state.value
  data.value = value
  if (!awaitingRead.value) rechecks = 0
  synced.value = Date.now()
  clock.value = synced.value
  const trip = value.travel
  if (!trip)
    return
  if (dog.value?.state !== 'idle')
    dogId.value = trip.plan?.dogId || trip.dogs.find(row => row.state === 'idle')?.id || 0
  if (!food.value?.unlocked || (!food.value.count && !food.value.order))
    foodId.value = trip.plan?.foodId || trip.foods.find(row => row.unlocked && row.count > 0)?.id || trip.foods.find(row => row.order)?.id || 0
  if (firstTrip)
    toyId.value = trip.plan?.toyId || 0
  else if (toyId.value && !toy.value?.count)
    toyId.value = 0
}
async function refresh(resetPolicy = false) {
  if (busy.value || requestReview.value)
    return
  lastAutomaticRead.value = Date.now()
  const value = await request()
  if (value) {
    apply(value, resetPolicy)
    if (!stale.value && (tab.value === 'party' || tab.value === 'book'))
      await readExtra(tab.value, book.value?.selected)
    if (!stale.value && tab.value === 'diary')
      await readDiaries()
  }
  else {
    stale.value = true
  }
}
const policySection = ref<HTMLElement | null>(null)
async function reviewRecoveredPolicy() {
  if (busy.value || stale.value || requestReview.value)
    return
  policyGroup.value = 'journey'
  await showTab('policy')
  await nextTick()
  policySection.value?.scrollIntoView?.({ block: 'start' })
  policySection.value?.focus?.({ preventScroll: true })
}
const rotationSettings = ref<HTMLElement | null>(null)
async function openRotationSettings() {
  if (busy.value || requestReview.value)
    return
  policyGroup.value = 'guard'
  await showTab('policy')
  await nextTick()
  rotationSettings.value?.scrollIntoView?.({ block: 'center' })
  rotationSettings.value?.querySelector?.<HTMLElement>('input, button, [role="switch"]')?.focus({ preventScroll: true })
}
async function showTab(key: Tab) {
  if (busy.value || requestReview.value)
    return
  if (key === 'policy' && !savedDraft.value && data.value)
    resetDraft(data.value.policy)
  tab.value = key
  if (key === 'party' || key === 'book') {
    book.value = null
    party.value = null
    await readExtra(key)
  }
  if (key === 'atlas' || key === 'trip')
    viewed.value[key] = true
  if (key === 'diary')
    await readDiaries()
  if (key === 'policy' && !data.value?.unavailable && Date.now() - synced.value >= 15000)
    await refresh()
}
function purchaseLimit(remaining: number) {
  return remaining === 99 ? '本次最多选择 9 份' : `当前还可购买 ${remaining} 份`
}

function confirmAction(action: 'start' | 'buy') {
  const trip = state.value
  if (!trip || !food.value || stale.value || busy.value || requestReview.value)
    return
  const base = { stamp: trip.stamp, action, foodId: food.value.id, count: count.value }
  if (action === 'start' && startReady.value) {
    openReview({
      title: '确认出发',
      text: `派${dog.value?.name}带上${food.value.name} × ${count.value}${toy.value ? `、${toy.value.name} × 1` : ''}出发，目标${toyId.value === 70110000 ? '熊猫基地' : food.value.destination}。按每份食物约 4 小时估算，实际时长以游戏行程为准。`,
      body: { ...base, dogId: dogId.value, toyId: toyId.value },
      path: '/action',
    })
  }
  if (action === 'buy' && food.value.order && trip.canBuy && count.value <= food.value.order.remaining) {
    const cost = food.value.order.price * count.value
    openReview({
      title: '购买游历食物',
      text: `手动使用 ${amount(cost)} 金币购买 ${food.value.name} × ${count.value} 并放入行囊。${purchaseLimit(food.value.order.remaining)}。手动购买独立于每日自动补给额度。`,
      body: { ...base, stamp: trip.supplyStamp || trip.stamp, cost },
      path: '/action',
    })
  }
}
function smartToyLabel(id: Policy['smartToyId']) {
  if (id === undefined || id === 'auto') return '自动选择玩具'
  if (id === 0) return '不带玩具'
  return `携带${state.value?.toys.find(row => row.id === id)?.name || '指定玩具'}，缺货时暂停个人出游和补购食物`
}
function setSmart(enabled: boolean, cap = data.value?.policy.dailyGold ?? 60000, draft?: Policy) {
  if (!data.value || busy.value || requestReview.value)
    return
  const selected = enabled ? { ...extras, ...(draft || data.value.policy) } : { ...data.value.policy, ...extras }
  selected.smartCount ??= 1
  selected.smartToyId ??= 'auto'
  if (!enabled) delete selected.travelFirst
  if (!checkBudget(selected))
    return
  const acceptBetterRouteGold = enabled && selected.buyForBetterRoute && !data.value.policy.buyForBetterRoute
  const body = {
    acceptSocial: enabled,
    ...(selected.travelFirst && { acceptGuardGap: true }),
    acceptFragments: enabled && selected.dailyFragments > 0,
    policy: { ...selected, rotateGuard: enabled && !!selected.rotateGuard, smart: enabled, dailyGold: cap, autoClaim: enabled, autoRewards: false, autoDepart: enabled },
    revision: data.value.revision,
    acceptGold: enabled && (cap > 0 || needsGoldConfirmation(selected, data.value.policy)),
    ...(acceptBetterRouteGold && { acceptBetterRouteGold: true }),
    ...(selected.quietGuard && { acceptQuietGuard: true }),
    ...(selected.quietBuy && { acceptQuietGold: true }),
  }
  if (enabled && (!Number.isInteger(cap) || cap < 0 || cap > 1000000)) {
    error.value = '请填写 0 至 100 万之间的整数'
    return
  }
  if (enabled) {
    if (stale.value)
      return
    openReview({
      title: '开启智能托管',
      text: `将自动出发、收信、结算并领取免费奖励。个人出游每次使用 ${selected.smartCount} 份食物，${smartToyLabel(selected.smartToyId)}。${guardPlan(selected)}库存优先级：${foodNames(selected.foodPriority ?? [], ' → ') || '按地图和图册选食物'}。${acceptBetterRouteGold ? '确认允许为更优路线额外消耗金币。' : ''}${goldText(body.policy)}${socialText(body.policy)}${timingText(body.policy)}`,
      path: '/policy',
      body,
    })
    return
  }
  manual.value = false
  void submit('/policy', body)
}
function changeSmart(enabled = false) {
  policy.value.smart = enabled
  policy.value.autoClaim = enabled
  policy.value.autoDepart = enabled
}
function changeBetterRoute(enabled = false) {
  const saved = data.value
  if (!saved || stale.value || busy.value || requestReview.value)
    return
  if (!enabled && saved.policy.buyForBetterRoute) {
    void submit('/policy', {
      policy: { ...saved.policy, buyForBetterRoute: false },
      revision: saved.revision,
    }, { ...policy.value, buyForBetterRoute: false })
    return
  }
  policy.value.buyForBetterRoute = enabled
}
function needsGoldConfirmation(selected: Policy, previous: Policy) {
  return selected.dailyGold > previous.dailyGold
    || (previous.buyFoodIds !== undefined && selected.buyFoodIds?.some(id => !previous.buyFoodIds?.includes(id)) === true)
}
function showInvalidBudget() {
  if (policy.value.smart && (!Number.isInteger(policy.value.dailyGold) || policy.value.dailyGold < 0 || policy.value.dailyGold > 1000000))
    policyGroup.value = 'supplies'
  else
    policyGroup.value = 'social'
  void nextTick(() => {
    const field = policySection.value?.querySelector?.<HTMLInputElement>('[data-auto-pane]:not([hidden]) input[type="number"]:invalid')
    field?.focus?.({ preventScroll: true })
    field?.scrollIntoView?.({ block: 'center' })
  })
}

function reviewPolicy() {
  if (!data.value || stale.value || busy.value || requestReview.value)
    return
  if (!checkBudget(policy.value)) {
    showInvalidBudget()
    return
  }
  if (policy.value.smart) {
    setSmart(true, policy.value.dailyGold, policy.value)
    return
  }
  const social = socialText(policy.value)
  const acceptGold = needsGoldConfirmation(policy.value, data.value.policy)
  const extra = social + timingText(policy.value) + (acceptGold ? goldText(policy.value) : '')
    + (policy.value.rotateGuard && !policy.value.autoDepart ? guardPlan(policy.value) : '')
  const body = {
    policy: { ...policy.value },
    ...(policy.value.travelFirst && { acceptGuardGap: true }),
    ...(policy.value.quietGuard && { acceptQuietGuard: true }),
    revision: data.value.revision,
    acceptSocial: !!social,
    acceptFragments: policy.value.dailyFragments > 0,
    acceptGold,
  }
  if (extra && !policy.value.autoDepart) {
    openReview({ path: '/policy', title: '确认游历托管设置', body, text: extra })
    return
  }
  if (policy.value.autoDepart) {
    const foodName = state.value?.foods.find(row => row.id === policy.value.foodId)?.name || '可用食物'
    const toyName = state.value?.toys.find(row => row.id === policy.value.toyId)?.name
    openReview({ path: '/policy', title: '保存自动出发设置', body, text: `首次自动领取免费行囊，每次使用 ${foodName} × ${policy.value.count}${toyName ? ` 和 ${toyName} × 1` : ''}。只使用已有物品，缺货时暂停，不会自动购买。${guardPlan(policy.value)}${extra}` })
    return
  }
  void submit('/policy', body)
}
async function submit(path: string, body: object, draft?: Policy) {
  if (busy.value)
    return
  requestReview.value = null
  const result = await request(path, body)
  if (!result) {
    stale.value = true
    return
  }
  if (path === '/policy') {
    if (!result.policy || !result.revision) {
      error.value = '设置保存结果不完整，请刷新核对。'
      stale.value = true
      return
    }
    data.value = { ...data.value, ...result }
    resetDraft(result.policy)
    if (draft)
      policy.value = draft
    rechecks = 0
    await refresh(false)
    message.value = result.policy.smart ? '智能托管已开启，将自动安排行程和领取奖励' : '已保存当前账号的游历设置'
  }
  else {
    if (result.travel) {
      apply(result)
      if (!stale.value && (tab.value === 'party' || tab.value === 'book'))
        await readExtra(tab.value, book.value?.selected)
      if (!stale.value && tab.value === 'diary')
        await readDiaries()
    }
    else {
      await refresh(false)
      if (!result.message) {
        error.value = '没有收到操作结果，请核对最新行程。'
        return
      }
    }
    if (result.failed)
      error.value = result.message || '本次操作未完成'
    else
      message.value = result.message || '已刷新行程'
  }
}
async function accept() {
  const review = requestReview.value
  if (!review || reviewSubmitting.value)
    return
  reviewSubmitting.value = true
  try {
    await submit(review.path, review.body)
  }
  finally {
    reviewSubmitting.value = false
  }
}
function claim(action: 'initial' | 'letter' | 'settle' | 'album' | 'pass') {
  if (state.value && !stale.value && !requestReview.value)
    void submit('/action', { stamp: state.value.stamp, action })
}

onMounted(() => {
  void refresh()
  timer = setInterval(() => {
    clock.value = Date.now()
    const trip = state.value
    const waitingForPack = ['diary', 'party', 'book'].includes(tab.value) && trip?.starter && (data.value?.policy.smart || trip.reviews.length)
    if (busy.value || requestReview.value || typeof document === 'undefined' || document.visibilityState !== 'visible')
      return
    if (awaitingRead.value && (tab.value === 'trip' || tab.value === 'policy')) {
      if (hasPolicyChanges.value)
        return
      const wait = rechecks === 0 ? 20000 : rechecks === 1 ? 60000 : 180000
      if (clock.value - Math.max(lastAutomaticRead.value, synced.value) >= wait) {
        rechecks++
        void refresh(false)
      }
      return
    }
    if (!['trip', 'party'].includes(tab.value) && !waitingForPack) return
    if (!trip) {
      const wait = data.value?.unavailable ? 1800000 : 180000
      if (clock.value - Math.max(lastAutomaticRead.value, synced.value) >= wait) {
        lastAutomaticRead.value = clock.value
        void refresh(false)
      }
      return
    }
    const justReturned = (trip.stage === 'traveling' && !left.value) || trip.stage === 'returning'
    const interval = justReturned || trip.invitationWait || trip.pendingTrip || trip.stage === 'preparing' || (data.value?.policy.smart && trip.plan?.action) ? 30000 : 120000
    if (clock.value - Math.max(lastAutomaticRead.value, synced.value) >= interval) {
      lastAutomaticRead.value = clock.value
      void refresh(false)
    }
  }, 1000)
})
onBeforeUnmount(() => clearInterval(timer))
defineExpose({ refresh, busy })
</script>

<template>
  <section id="pet-travel" aria-label="宠物游历" class="travel overflow-clip rounded-2xl bg-white text-slate-800 shadow-sm dark:bg-gray-800 dark:text-gray-100">
    <header class="travel-hero">
      <TravelLandscape class="trail-art" />
      <div class="relative px-5 py-6 sm:px-7 sm:py-7">
        <div class="flex flex-wrap items-center gap-2">
          <span class="i-fas-paw" />
          <h2 class="text-xl font-bold tracking-wide">
            宠物游历
          </h2>
          <span class="rounded-full bg-white/65 px-2.5 py-1 text-xs font-semibold">川蜀之旅</span>
        </div>
        <p class="mt-3 flex flex-wrap gap-x-3 text-sm font-medium">
          <template v-if="state">
            <span>{{ state.travelingName }}{{ stageNames[state.stage] }}</span>
            <span v-if="state.level">
              探险 Lv.{{ state.level }} · 经验 {{ state.exp }}
              <span v-if="state.progress?.nextExp === -1">（已满级）</span>
              <span v-else-if="state.progress?.nextExp && state.progress.nextExp > 0"> / {{ state.progress.nextExp }}</span>
            </span>
          </template>
          <template v-else>
            {{ busy ? '正在读取行程…' : '带上行囊，与小狗一起探访川蜀' }}
          </template>
        </p>
        <p v-if="state?.stage === 'traveling' && state.end" class="mt-1 text-sm">
          距归家 <strong class="ml-1 text-xl tabular-nums">{{ formatDuration(left) }}</strong>
        </p>
        <p v-else-if="state?.stage === 'traveling'" class="mt-1 text-sm">
          已出发，等待行程时间
        </p>
        <p v-else-if="state?.stage === 'preparing' && state.preparedAt > now" class="mt-1 text-sm">
          距启程 {{ formatDuration(state.preparedAt - now) }}
        </p>
        <p v-else-if="state?.stage === 'settle'" class="mt-1 text-sm">
          小狗回来了，看看这次带回了什么。
        </p>
        <p v-else-if="state?.stage === 'home'" class="mt-1 text-sm">
          {{ state.dogs.filter(row => row.state === 'idle').length }} 只空闲 · {{ state.letters.filter(row => row.ready).length }} 封新来信
        </p>
        <button type="button" class="travel-reload mt-3 inline-flex items-center gap-1.5 rounded-xl bg-white/75 px-3 text-sm font-semibold" :disabled="busy" @click="refresh()">
          <span class="i-carbon-renew" :class="{ 'animate-spin': busy }" />
          刷新行程
        </button>
      </div>
    </header>
    <dl
      v-if="state?.stage === 'traveling' && !stale && (state.end > 0 || state.luggage.length || state.companions.length)"
      aria-label="本次行程"
      class="trip-summary flex flex-wrap gap-x-6 gap-y-1.5 border-b border-emerald-800/10 bg-emerald-50/60 px-5 py-3 text-sm dark:border-emerald-200/10 dark:bg-emerald-900/20 sm:px-7"
    >
      <div v-if="state.end > 0" class="flex gap-2">
        <dt class="shrink-0 text-emerald-800 dark:text-emerald-200">
          预计归家
        </dt>
        <dd class="font-semibold tabular-nums">
          {{ timeOf(state.end) }}
        </dd>
      </div>
      <div v-if="state.luggage.length" class="min-w-0 flex gap-2">
        <dt class="shrink-0 text-emerald-800 dark:text-emerald-200">
          行囊
        </dt>
        <dd>{{ rewardText(state.luggage) }}</dd>
      </div>
      <div v-if="state.companions.length" class="min-w-0 flex gap-2">
        <dt class="shrink-0 text-emerald-800 dark:text-emerald-200">
          同行伙伴
        </dt>
        <dd>{{ state.companions.join('、') }}</dd>
      </div>
    </dl>
    <div class="px-4 py-4 sm:px-6 sm:py-5">
      <aside v-if="data?.goldLocked && !stale" role="status" class="mb-4 flex items-start gap-3 rounded-2xl bg-amber-50 p-4 text-amber-950 dark:bg-amber-900/25 dark:text-amber-100">
        <span aria-hidden="true" class="i-carbon-document-protected shrink-0 text-xl" />
        <div v-if="data.goldConflict">
          <h3 class="text-sm font-semibold">
            补购回执与订单不符，今天暂停游历补购
          </h3>
          <p class="mt-1 text-sm leading-relaxed">
            请在小游戏核对扣款和行囊。已有食物可照常使用。北京时间次日零点按原设置恢复，未结订单仍需等待行囊到账。
          </p>
        </div>
        <div v-else>
          <h3 class="text-sm font-semibold">旧金币记录已备份，今天只用库存</h3>
          <p class="mt-1 text-sm leading-relaxed">补购总额与记录无法对上，今天暂停游历补购。收信、结算和使用现有食物出发照常。北京时间次日零点按原设置恢复，未结订单仍受保护。</p>
        </div>
      </aside>
      <aside v-else-if="data?.goldRecovered && !stale" role="status" class="mb-4 rounded-xl bg-emerald-500/10 p-3 text-sm">
        已备份往日金币记录，今天按原设置计算额度。未结订单仍受保护。
      </aside>
      <aside v-if="data?.policyRecovered && !stale" role="status" class="mb-4 flex flex-wrap items-center gap-3 rounded-2xl bg-amber-50 p-4 text-amber-950 dark:bg-amber-900/25 dark:text-amber-100">
        <span aria-hidden="true" class="i-carbon-document-protected text-2xl" />
        <div class="min-w-0 flex-1 basis-52">
          <h3 class="text-sm font-bold">游历记录已恢复，托管已暂停</h3>
          <p class="mt-1 text-xs leading-relaxed">
            旧设置有缺项或已失效。已备份原记录，保留已有订单和今日用量。请核对托管选项后保存。
          </p>
        </div>
        <button type="button" class="min-h-10 rounded-xl bg-amber-100 px-3 text-sm font-semibold text-amber-950 hover:bg-amber-200" :disabled="busy" @click="reviewRecoveredPolicy">
          核对托管设置
        </button>
      </aside>
      <section v-if="showRoster && state" class="mb-5" aria-label="我的宠物">
        <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 class="flex items-center gap-2 font-bold">
            <span class="i-fas-paw text-amber-600" /> 我的宠物
            <span class="rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-900">{{ state.dogs.length }} 只</span>
          </h3>
          <button type="button" class="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-emerald-700 dark:text-emerald-300" @click="openRotationSettings">
            {{ data?.policy.rotateGuard ? '自动换岗已开启' : '配置自动换岗' }} <span class="i-carbon-arrow-right" />
          </button>
        </div>
        <div class="grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-4">
          <article v-for="row in state.dogs" :key="row.id" class="pet-slot" :class="{ 'pet-guard': row.state === 'guard' }">
            <div class="mb-3 flex flex-wrap items-center justify-between gap-1">
              <span class="pet-mark" :class="row.state === 'guard' ? 'i-carbon-security' : row.state === 'away' ? 'i-carbon-map' : 'i-fas-paw'" />
              <span class="text-xs font-semibold">{{ dogStatus(row) }}</span>
            </div>
            <h4 class="text-base font-bold">{{ row.name }}</h4>
            <p class="mb-3 mt-1 flex-1 text-xs leading-relaxed opacity-80">{{ row.skill || '日常陪伴' }}</p>
            <p v-if="row.state === 'guard' && state.guard?.known" class="text-xs">
              保护剩余 {{ formatDuration(protectionLeft) }}
            </p>
            <button v-else-if="state.guard?.available.includes(row.id)" class="pet-switch" type="button" :disabled="busy || stale || guardChanging" @click="guardReview(row)">
              安排看家
            </button>
          </article>
        </div>
        <p v-if="state.guardMessage" class="travel-hint mt-2">{{ state.guardMessage }}</p>
        <p v-if="state.guard && !state.guard.known" class="travel-hint mt-2">未读到完整的保护记录，换岗暂停。</p>
      </section>
      <div v-if="data && (state || data.unavailable || data.policy.smart)" class="smart-trip mb-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl p-4">
        <div class="min-w-0 flex-1" style="flex-basis: 17rem">
          <h3 class="flex flex-wrap items-center gap-2 text-sm font-bold">
            <span class="i-carbon-compass text-lg text-emerald-700 dark:text-emerald-300" />
            {{ data.policy.smart ? (data.unavailable ? '托管已预约' : '智能托管中') : '智能托管' }}
            <span v-if="data.policy.smart" class="h-2 w-2 rounded-full bg-emerald-500" />
          </h3>
          <p class="mt-1 text-sm leading-relaxed">
            <template v-if="state?.dailyQuiet">
              {{ quietText(data.policy, data.goldLocked) || '静默时段 · 个人行程与好友互动均已暂停' }}
            </template>
            <template v-else-if="invitationWait">
              {{ invitationLeft ? '正在等候同游邀请' : '等待结束，正在核对出发条件' }}
            </template>
            <template v-else>
              {{ state?.plan?.reason || '自动选宠物、规划路线、收信和领奖' }}
            </template>
          </p>
          <p class="travel-hint mt-1">
            <template v-if="data.policy.smart">个人出游 · {{ data.policy.smartCount ?? 1 }} 份 · {{ smartToyLabel(data.policy.smartToyId) }} · </template>
            <span v-if="data.goldLocked">今日只用库存</span>
            <template v-else>
              {{ data.policy.smart ? `本日已占用 ${amount(data.spent)} / ${amount(data.policy.dailyGold)} 金币` : '自动选路、收信、结算和领奖' }}
              <template v-if="data.policy.smart">
                · {{ data.policy.dailyGold && data.policy.buyFoodIds?.length !== 0 ? `今日自动补给剩余 ${amount(goldRemaining)} 金币` : '仅使用已有行囊' }}
              </template>
            </template>
            · 不花钻石
          </p>
        </div>
        <BaseButton v-if="!data.policy.smart" :disabled="busy || stale || (!state && !data.unavailable)" @click="setSmart(true)">
          {{ data.unavailable ? '开放后自动托管' : '开启智能托管' }}
        </BaseButton>
        <BaseButton v-else variant="outline" :disabled="busy" @click="setSmart(false)">
          暂停托管
        </BaseButton>
      </div>
      <section v-if="invitationWait && invitationLeft && !stale" aria-label="等待同游" class="mb-4 rounded-2xl bg-teal-50 p-4 text-teal-950 dark:bg-teal-900/30 dark:text-teal-100">
        <div class="flex flex-wrap items-center justify-between gap-2 text-sm font-semibold">
          <span class="inline-flex items-center gap-2"><span aria-hidden="true" class="i-carbon-time" />等待同游</span>
          <span class="tabular-nums">还剩 {{ formatDuration(invitationLeft) }}</span>
        </div>
        <div class="my-2 h-1 overflow-hidden rounded-full bg-teal-200/60">
          <div class="h-full bg-teal-600" :style="{ width: Math.min(100, 100 * invitationLeft / Math.max(1, (data?.policy.joinWaitMinutes || 0) * 60)) + '%' }" />
        </div>
        <p class="text-xs leading-relaxed">
          {{ state?.dailyQuiet ? '静默时段不检查好友邀请。' : '每分钟按同游名单核对邀请，受邀出发无需行囊。' }}到时按原设置单独出发。
        </p>
      </section>
      <nav aria-label="游历内容" class="grid grid-cols-3 mb-4 gap-1 rounded-xl bg-slate-100 p-1 lg:grid-cols-6 dark:bg-slate-900/60">
        <button
          v-for="item in tabs" :key="item.key" type="button" :aria-pressed="tab === item.key" :disabled="busy"
          class="flex items-center justify-center gap-1 rounded-lg px-1 text-xs font-medium sm:text-sm"
          :class="tab === item.key ? 'bg-white text-emerald-800 shadow-sm dark:bg-slate-700 dark:text-emerald-300' : 'text-slate-700 dark:text-slate-300'"
          @click="showTab(item.key)"
        >
          <span class="hidden sm:inline-block" :class="item.icon" />
          {{ item.label }}
          <span v-if="unseen(item.key)" class="h-1.5 w-1.5 rounded-full bg-amber-500" aria-label="有新内容" />
          <span v-if="item.key === 'policy' && (data?.policy.autoClaim || data?.policy.autoRewards || data?.policy.autoDepart || (data && socialText(data.policy)))" class="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-label="已开启" />
        </button>
      </nav>
      <p v-if="state?.unread && Object.values(state.unread).some(Boolean) && tab !== 'policy'" class="travel-hint mb-3">
        橙点表示新内容。查看后仅在本页面隐藏，不会清除游戏内的提示。
      </p>
      <p v-if="stale || error || data?.notice" role="alert" class="mb-4 rounded-xl bg-amber-50 p-3 text-sm text-amber-800 [overflow-wrap:anywhere] dark:bg-amber-900/25 dark:text-amber-200">
        {{ error || data?.notice || '当前数据可能已变化，请刷新行程再操作。' }}
      </p>
      <p v-else-if="message && awaitingReceipt" role="status" class="mb-4 rounded-xl bg-amber-50 p-3 text-sm text-amber-800 dark:bg-amber-900/25 dark:text-amber-200">
        {{ message }}
      </p>
      <p v-else-if="message" role="status" class="mb-4 rounded-xl bg-emerald-50 p-3 text-sm text-emerald-800 dark:bg-emerald-900/25 dark:text-emerald-200">
        {{ message }}
      </p>

      <p v-if="state?.awaitingSupply" role="status" class="mb-4 rounded-xl bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-900/20 dark:text-amber-100">
        上次补给仍在核对库存和回执，暂不重复下单。可刷新行程查看最新进度。
      </p>
      <div v-if="state?.starter && tab !== 'policy'" class="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-amber-50 p-4 text-sm text-amber-950 dark:bg-amber-900/20 dark:text-amber-100">
        <div>
          <h3 class="font-semibold">
            <span class="i-carbon-gift mr-1 inline-block align-middle" /> 首次游历 · 免费行囊
          </h3>
          <p v-if="state.starterItems.length" class="my-1">
            {{ rewardText(state.starterItems) }}
          </p>
          <p>{{ state.canInitial ? '领取后即可出发，首趟归家后可以查看日记。' : '正在核对行囊，暂不重复领取。' }}</p>
        </div>
        <BaseButton v-if="state.canInitial" :disabled="busy || stale" @click="claim('initial')">
          领取初始行囊
        </BaseButton>
      </div>
      <div v-if="tab === 'trip' && state" class="space-y-4">
        <div v-if="state.progress" class="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
          <span v-if="state.progress.cities != null" class="flex items-center gap-1.5"><span class="i-carbon-location text-emerald-600" />到访 <b>{{ state.progress.cities }} / 11</b></span>
          <span v-if="data?.policy.smart || data?.policy.autoRewards" class="flex items-center gap-1.5">
            <span class="i-carbon-checkmark-filled text-emerald-600" />免费奖励自动领取中
          </span>
        </div>
        <TravelRewards
          v-if="state.progress" :progress="state.progress" :now="now" :busy="busy || stale || !!requestReview"
          :automatic="!!(data?.policy.smart || data?.policy.autoRewards)" @claim="claim"
        />
        <div v-if="state.reviews.length" class="text-sm text-amber-700 dark:text-amber-300">
          正在核对{{ state.reviews.join('、') }}，行程会自动刷新。
        </div>
        <div v-if="(state.stage !== 'home' && state.stage !== 'traveling') || state.canClaim || state.canSettle || state.pendingRewards?.length" class="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-emerald-50 p-4 dark:bg-emerald-900/20">
          <div class="min-w-0 flex-1 space-y-1">
            <p v-if="state.stage === 'preparing'" class="text-sm font-semibold">
              行囊已装好，准备启程
            </p>
            <p v-else-if="state.stage === 'returning'" class="text-sm font-semibold">
              正在更新归家状态
            </p>
            <p v-if="state.stops.length && state.stage === 'settle'" class="text-sm font-semibold">
              {{ state.stops.map(row => row.name).join(' · ') }}
            </p>
            <p v-if="state.pendingRewards?.length" class="text-sm">
              {{ rewardText(state.pendingRewards) }}
            </p>
            <p v-if="state.stage !== 'traveling' && state.luggage.length" class="travel-hint">
              {{ rewardText(state.luggage) }}
            </p>
            <p v-if="state.stage !== 'traveling' && state.companions.length" class="travel-hint">
              同行伙伴 {{ state.companions.join('、') }}
            </p>
            <p v-if="state.canClaim" class="text-sm">
              {{ data?.policy.autoClaim ? '托管将自动收取来信奖励' : '有新的旅途来信' }}
            </p>
          </div>
          <div class="flex flex-wrap gap-2">
            <BaseButton v-if="state.canClaim" variant="secondary" :disabled="busy || stale" @click="claim('letter')">
              领取来信
            </BaseButton>
            <BaseButton v-if="state.canSettle" :disabled="busy || stale" @click="claim('settle')">
              领取归家奖励
            </BaseButton>
          </div>
        </div>
        <div v-if="state.stage === 'traveling' && state.end > state.start && state.start > 0" class="flex items-center gap-3 text-xs text-slate-500 dark:text-slate-400">
          出发
          <progress aria-label="游历进度" class="h-2 min-w-0 flex-1 accent-emerald-600" :max="state.end - state.start" :value="Math.max(0, now - state.start)" />
          归家
        </div>

        <button v-if="data?.policy.smart && state.stage === 'home'" type="button" class="flex items-center gap-2 text-sm text-emerald-800 dark:text-emerald-300" :aria-expanded="manual" @click="manual = !manual">
          <span :class="manual ? 'i-carbon-chevron-up' : 'i-carbon-chevron-down'" /> {{ manual ? '收起' : '查看' }}宠物与行囊
        </button>
        <div v-if="!data?.policy.smart || manual || state.stage !== 'home'" class="grid gap-5 lg:grid-cols-2">
          <div class="min-w-0">
            <div class="mb-2.5 flex items-center justify-between gap-2">
              <h3 class="text-sm font-semibold">
                出行伙伴
              </h3>
              <span class="travel-hint">同时只能有一只在外游历</span>
            </div>
            <div class="grid grid-cols-2 gap-2">
              <button
                v-for="row in state.dogs" :key="row.id" class="dog-choice flex flex-col items-start gap-1 p-3 text-left"
                :aria-pressed="row.id === dogId && state.stage === 'home'" :disabled="busy || row.state !== 'idle' || !state.canStart" @click="dogId = row.id"
              >
                <span class="flex flex-wrap items-center gap-2 text-sm font-semibold">
                  <span class="i-fas-paw" :class="row.state === 'idle' ? 'text-amber-500' : 'text-slate-400'" />
                  {{ row.name }}
                  <span v-if="row.id === dogId && state.canStart" class="i-carbon-checkmark-filled text-emerald-600" />
                </span>
                <span v-if="row.skill" class="travel-hint">{{ row.skill }}</span>
                <span class="text-xs" :class="row.state === 'idle' ? 'text-emerald-700 dark:text-emerald-300' : 'text-slate-500 dark:text-slate-400'">{{ dogStatus(row) }}</span>
              </button>
            </div>
            <p v-if="!state.guardKnown" class="travel-hint mt-2">
              暂时无法核对守卫犬，已暂停出发，请刷新行程。
            </p>
            <p v-else-if="!state.dogs.length" class="travel-hint mt-2">
              还没有可参与游历的宠物，请先在游戏内开启游历。
            </p>
            <p v-else-if="state.stage === 'home' && !dog" class="travel-hint mt-2">
              暂无空闲宠物。守卫中的狗会继续留在农场。
            </p>
          </div>

          <div v-if="state.stage === 'home' && !state.starter" class="min-w-0">
            <h3 class="mb-2 text-sm font-semibold">
              整理行囊
            </h3>
            <div class="grid grid-cols-[minmax(0,1fr)_5rem] gap-2.5">
              <label>食物
                <select v-model="foodId" :disabled="busy">
                  <option v-for="row in state.foods" :key="row.id" :value="row.id" :disabled="!row.unlocked">{{ row.name }} × {{ row.count }} · {{ row.unlocked ? row.destination : '未解锁' }}</option>
                </select>
              </label>
              <label>份数
                <select v-model="count" :disabled="busy"><option v-for="n in 9" :key="n" :value="n">{{ n }}</option></select>
              </label>
              <label class="col-span-2">玩具
                <select v-model="toyId" :disabled="busy">
                  <option :value="0">不带玩具</option>
                  <option v-for="row in state.toys" :key="row.id" :value="row.id" :disabled="!row.count">{{ row.name }} × {{ row.count }}</option>
                </select>
              </label>
            </div>
            <p v-if="food" class="travel-hint mt-2">
              估计约 {{ count * 4 }} 小时，实际时长以游戏行程为准。{{ toyId === 70110000 ? '携带绣花探索熊猫基地' : `优先探索${food.destination}` }}
            </p>
            <p v-if="food && food.count < count" class="mt-1 text-xs text-amber-700 dark:text-amber-300">
              行囊食物不足，请更换或补充食物。
            </p>
            <p v-if="food?.order" class="travel-hint mt-2">
              {{ purchaseLimit(food.order.remaining) }}。手动购买独立于每日自动补给额度。
              <span v-if="count > food.order.remaining">所选份数超过限购。</span>
              <span v-else-if="data?.goldLocked">今日暂停游历补购，可使用现有食物。</span>
              <span v-else-if="!state.canBuy">正在核对行囊或上一笔操作。</span>
            </p>
            <p v-else-if="food?.unlocked" class="travel-hint mt-2">
              当前没有可购买的金币报价。
            </p>
            <div class="mt-3 flex flex-wrap items-center gap-2">
              <BaseButton :disabled="busy || !startReady" @click="confirmAction('start')">
                出发游历
              </BaseButton>
              <BaseButton v-if="food?.order" variant="outline" :disabled="busy || stale || !state.canBuy || count > food.order.remaining" @click="confirmAction('buy')">
                补买 {{ count }} 份 · {{ amount(food.order.price * count) }} 金币
              </BaseButton>
            </div>
          </div>
          <div v-else>
            <h3 class="mb-2 text-sm font-semibold">
              旅途来信
            </h3>
            <p v-if="!state.letters.length" class="travel-hint">
              旅途中收到的信件会显示在这里。
            </p>
            <div v-for="letter in state.letters" :key="letter.key" class="mb-2 rounded-lg bg-slate-50 p-3 text-sm dark:bg-slate-700/50">
              {{ letter.dog }} · {{ timeOf(letter.created) }} · {{ letter.ready && state.canClaim ? '可领取' : '已查阅' }}
              <p class="travel-hint">
                {{ rewardText(letter.rewards) }}
              </p>
            </div>
          </div>
        </div>
        <div v-if="state.recent && (state.recent.source || message !== state.recent.message || state.recent.rewards?.length)" class="travel-hint border-t border-slate-100 pt-3 dark:border-slate-700">
          <span v-if="state.recent.source">{{ state.recent.source === 'auto' ? '自动' : '手动' }} · </span>
          {{ state.recent.message }} <strong>{{ rewardText(state.recent.rewards) }}</strong>
        </div>
      </div>

      <TravelParty
        v-else-if="tab === 'party' && state && !state.starter && party"
        :info="party" :now="now" :busy="busy || stale || !!requestReview" :companions="state.companions"
        @invite="invite" @join="join" @settings="showTab('policy')"
      />
      <TravelPostcards
        v-else-if="tab === 'book' && state && !state.starter && book"
        :book="book" :busy="busy || stale || !!requestReview"
        @select="readExtra('book', $event)" @review="reviewExtra" @settings="showTab('policy')"
      />
      <TravelAtlas
        v-else-if="tab === 'atlas' && state?.progress && !state.starter"
        :progress="state.progress" :level="state.level" :exp="state.exp" :foods="state.foods"
        :busy="busy || stale || !!requestReview" @pack="useFood"
      />
      <p v-else-if="busy && (tab === 'party' || tab === 'book')" role="status" class="travel-hint">
        正在读取{{ tab === 'party' ? '好友和邀请' : '图册和收件箱' }}…
      </p>
      <div v-else-if="tab === 'diary' && !state?.starter" class="grid gap-3 md:grid-cols-2">
        <p v-if="busy" role="status" class="travel-hint">
          正在读取游历日记…
        </p>
        <p v-else-if="diaryNotice" class="travel-hint">
          {{ diaryNotice }}
        </p>
        <p v-else-if="diaries && !diaries.length" class="travel-hint">
          暂无游历日记，宠物归家后再来看看。
        </p>
        <p v-if="diaries?.length || otherReceipts.length" class="travel-hint col-span-full">
          本账号保留最近 32 条有奖励明细的领取回执。日记记录与实际领取分列，奖励不相加。
        </p>
        <article v-for="(entry, index) in diaries" :key="index" class="rounded-xl bg-amber-50/80 p-4 dark:bg-amber-900/15">
          <div class="flex flex-wrap items-baseline justify-between gap-2">
            <h3 class="font-bold">
              {{ entry.title || entry.place || '旅途手记' }}
            </h3>
            <span class="travel-hint">{{ entry.date || timeOf(entry.created) }}</span>
          </div>
          <p class="travel-hint mt-1">
            {{ [entry.place, entry.weather, entry.dog, entry.companion, entry.companionPlace !== entry.place && entry.companionPlace].filter(Boolean).join(' · ') }}
          </p>
          <p v-if="entry.events?.length" class="mt-2 text-xs font-semibold">
            {{ entry.events.join(' · ') }}
          </p>
          <p class="mt-2 whitespace-pre-wrap text-sm leading-relaxed">
            {{ entry.body }}
          </p>
          <p v-if="entry.rewards?.length" class="mt-3 text-xs text-amber-700 dark:text-amber-300">
            日记记录 · {{ rewardText(entry.rewards) }}
          </p>
          <div v-if="entry.receipts?.length" class="mt-3 border-t border-amber-500/20 pt-2 text-xs text-emerald-800 leading-relaxed space-y-1 dark:text-emerald-300">
            <b>已确认领取</b>
            <p v-for="receipt in entry.receipts" :key="receipt.ref">
              {{ receiptText(receipt) }}
            </p>
          </div>
          <p v-else class="travel-hint mt-2">
            暂无可匹配到本次行程的领取回执
          </p>
        </article>
        <section v-if="otherReceipts.length" class="col-span-full rounded-xl bg-slate-50 p-3 text-sm space-y-1 dark:bg-slate-900/50">
          <h3 class="font-semibold">
            已领取 · 尚未匹配到当前日记
          </h3>
          <p v-for="receipt in otherReceipts" :key="receipt.ref" class="travel-hint">
            {{ receiptText(receipt) }}
          </p>
        </section>
        <BaseButton v-if="diaryCursor" variant="outline" :disabled="busy" @click="readDiaries(diaryCursor)">
          查看更早的日记
        </BaseButton>
      </div>

      <fieldset v-else-if="tab === 'policy' && data" ref="policySection" :disabled="busy || !!requestReview" tabindex="-1" class="auto-surface auto-stack policy-panel m-0 min-w-0 scroll-mt-20 border-0 p-0">
        <AutomationSections v-model="policyGroup" :sections="policyGroups" scope="pet" label="宠物托管分组" />

        <div :hidden="policyGroup !== 'journey'" class="auto-stack" data-auto-pane="journey">
          <div class="auto-columns">
            <section class="auto-block space-y-3">
              <h3 class="auto-title">
                <span class="auto-icon"><span class="i-carbon-map" aria-hidden="true" /></span>
                出发与领奖
              </h3>
              <BaseSwitch :model-value="policy.smart" label="智能托管游历" @update:model-value="changeSmart" />
              <div v-if="policy.smart" class="space-y-2">
                <p class="text-sm font-semibold">
                  优先探索新城市，补齐明信片
                </p>
                <p class="travel-hint">
                  结合宠物特长、休息时间和库存安排下一趟。个人食物不足时按设置补足缺量，接受邀请时只派宠物，不带食物和玩具。{{ guardPlan(policy) }}自动领取初始行囊、来信、归家、图册和已解锁的纪行奖励。
                </p>
                <label class="auto-fields">
                  智能托管个人出游份数
                  <select v-model="policy.smartCount" aria-label="智能托管个人出游份数">
                    <option v-for="n in 9" :key="n" :value="n">{{ n }} 份</option>
                  </select>
                </label>
                <label class="auto-fields">
                  个人出游玩具偏好
                  <select v-model="policy.smartToyId" aria-label="智能托管个人出游玩具">
                    <option value="auto">自动选择</option>
                    <option :value="0">不带玩具</option>
                    <option v-for="row in state?.toys" :key="row.id" :value="row.id">{{ row.name }} × {{ row.count }}</option>
                  </select>
                </label>
                <p v-if="typeof policy.smartToyId === 'number' && policy.smartToyId" class="travel-hint">
                  指定玩具缺货时暂停个人出游和补购食物，仍可接受同游邀请。
                </p>
                <div class="auto-row auto-note" :class="{ 'is-cost': policy.dailyGold > 0 && policy.buyFoodIds?.length !== 0 }">
                  <span>自动补给 · {{ supplySummary }}</span>
                  <button type="button" class="auto-button" @click="policyGroup = 'supplies'">
                    设置补给<span aria-hidden="true" class="i-carbon-arrow-right" />
                  </button>
                </div>
              </div>
              <div v-else class="auto-list">
                <BaseSwitch v-model="policy.autoRewards" label="自动领取图册奖励与已解锁的纪行奖励" />
                <BaseSwitch v-model="policy.autoClaim" label="自动领取初始行囊、来信与归家奖励" />
                <BaseSwitch v-model="policy.autoDepart" label="自动出发" />
              </div>
              <div v-if="!policy.smart && policy.autoDepart" class="auto-fields">
                <label>出行伙伴
                  <select v-model="policy.dogId">
                    <option :value="0">空闲宠物轮换</option>
                    <option v-for="row in state?.dogs" :key="row.id" :value="row.id">{{ row.name }} · {{ dogStatus(row) }}</option>
                  </select>
                </label>
                <label>食物偏好
                  <select v-model="policy.foodId">
                    <option :value="0">任意有库存的食物</option>
                    <option v-for="row in state?.foods" :key="row.id" :value="row.id">{{ row.name }} × {{ row.count }}</option>
                  </select>
                </label>
                <label>每次携带
                  <select v-model="policy.count"><option v-for="n in 9" :key="n" :value="n">{{ n }} 份</option></select>
                </label>
                <label>玩具偏好
                  <select v-model="policy.toyId">
                    <option :value="0">不带玩具</option>
                    <option v-for="row in state?.toys" :key="row.id" :value="row.id">{{ row.name }} × {{ row.count }}</option>
                  </select>
                </label>
              </div>
              <p v-if="!policy.smart" class="travel-hint">
                单独开启图册与纪行领奖不会派遣宠物或花费金币。自动出发仅使用现有行囊。{{ guardPlan(policy) }}出游时会跳过休息中的宠物。指定物品不足时暂停出发，不会自动购买。
              </p>
              <section v-if="policy.smart || policy.autoDepart || policy.autoClaim" aria-label="静默时段的个人行程" class="auto-note">
                <BaseSwitch :model-value="policy.quietTravel" label="静默时段继续个人游历" @update:model-value="changeQuiet('quietTravel', $event)" />
                <p class="travel-hint">
                  按设置收信、结算、出发和领取免费初始行囊，暂停同游邀请和明信片互动。手动暂停和重点防护仍然生效。
                </p>
                <div v-if="policy.quietTravel && (policy.smart || policy.autoDepart)" class="auto-list">
                  <BaseSwitch :model-value="policy.quietGuard" :disabled="!allowQuietGuard" label="静默时段允许换岗" @update:model-value="changeQuiet('quietGuard', $event)" />
                  <p class="travel-hint">
                    {{ allowQuietGuard ? '只在有可用宠物接班时换岗，不撤岗。' : '请先在「看家」中开启自动换岗。' }}
                  </p>
                  <BaseSwitch :model-value="policy.quietBuy" :disabled="!allowQuietBuy" label="静默时段允许金币补购" @update:model-value="changeQuiet('quietBuy', $event)" />
                  <p class="travel-hint">
                    {{ allowQuietBuy ? `仅按补购名单补足本趟缺量，与日间共用每日 ${amount(policy.dailyGold)} 金币上限。有可用库存时不买。` : '需要智能托管、正数金币上限和可补购的食物。' }}
                  </p>
                  <p class="travel-hint">
                    两项均默认关闭。开启后保存并确认才生效，关闭立即保存。
                  </p>
                </div>
              </section>
            </section>
            <section v-if="state?.dogs.length || priority.length" aria-label="出游优先级" class="auto-block space-y-3">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <h3 class="auto-title">
                  出游优先级
                </h3>
                <button v-if="priority.length" type="button" class="px-2 text-xs underline" :disabled="busy" @click="policy.dogPriority = []">
                  清除排序
                </button>
              </div>
              <p class="travel-hint">
                {{ fixedDog ? '已指定出行伙伴，自动出发只等这只宠物。改为空闲宠物轮换后按下方顺序选择。' : '自动出发和接受同游时从上到下选空闲宠物。没有可用首选时，其他宠物仍按原策略选择。' }}
              </p>
              <ol v-if="ranked.length" class="space-y-2">
                <li v-for="(item, index) in ranked" :key="item.id" class="flex flex-wrap items-center gap-2 rounded-xl bg-white px-3 py-1 dark:bg-slate-800">
                  <span class="min-w-0 flex-1 basis-28">
                    <b>{{ index + 1 }} · {{ item.dog?.name || '暂不可用的宠物' }}</b>
                    <span v-if="item.dog" class="travel-hint block">{{ dogStatus(item.dog) }}</span>
                  </span>
                  <div class="flex gap-2 text-xs">
                    <button
                      v-for="btn in orderControls" :key="btn.step" type="button" :aria-label="`${btn.name}第 ${index + 1} 位`" class="px-1 disabled:opacity-40"
                      :disabled="busy || index + btn.step < 0 || index + btn.step >= ranked.length" @click="moveDog(index, btn.step)"
                    >
                      {{ btn.name }}
                    </button>
                  </div>
                </li>
              </ol>
              <div v-if="unranked.length" class="flex flex-wrap gap-2">
                <button v-for="row in unranked" :key="row.id" type="button" class="dog-choice px-3 text-xs" :disabled="busy || priority.length >= 32" @click="policy.dogPriority = [...priority, row.id]">
                  优先选择{{ row.name }} · {{ dogStatus(row) }}
                </button>
              </div>
              <p class="travel-hint">
                保存游历设置后生效。清除排序可恢复默认选择。
              </p>
            </section>
          </div>
        </div>

        <div :hidden="policyGroup !== 'guard'" class="auto-stack" data-auto-pane="guard">
          <div ref="rotationSettings" class="auto-block scroll-mt-20">
            <h3 class="auto-title">
              <span class="auto-icon"><span class="i-carbon-security" aria-hidden="true" /></span>
              看家安排
            </h3>
            <BaseSwitch :model-value="!!policy.rotateGuard" label="自动换岗看家" @update:model-value="switchRotation(!!$event)" />
          </div>
          <section v-if="state?.dogs.length || guardPriority.length" aria-label="看家优先级" class="guard-order auto-block space-y-3">
            <div class="flex flex-wrap items-center justify-between gap-x-2">
              <h3 class="inline-flex items-center gap-1.5 font-bold">
                <span aria-hidden="true" class="i-carbon-security text-emerald-600" />看家优先级
              </h3>
              <button v-if="guardPriority.length" type="button" class="px-1 text-xs underline" :disabled="busy" @click="clearGuards">
                清除看家排序
              </button>
            </div>
            <div v-if="currentGuard && !stale" class="flex flex-wrap items-center justify-between gap-1 rounded-xl bg-emerald-100/70 px-3 py-2 text-xs text-emerald-900 dark:bg-emerald-900/40 dark:text-emerald-100">
              <span>当前看家 <strong>{{ currentGuard.name }}</strong></span>
              <span class="tabular-nums">保护剩余 {{ formatDuration(protectionLeft) }}</span>
            </div>
            <p class="travel-hint">
              可以只选 1 只。首选出游时由备选接班，回来休息时也能看家。
            </p>
            <button
              v-if="bonusGuards.length && String(guardPriority) !== String(bonusGuards)" type="button"
              class="min-h-11 rounded-xl bg-white px-3 text-sm text-emerald-800 font-semibold dark:bg-slate-800 dark:text-emerald-200"
              :disabled="busy" @click="useBonusGuards"
            >
              <span aria-hidden="true" class="i-carbon-star-filled mr-1 align-middle text-amber-500" />只选加成宠物
            </button>
            <ol v-if="guardRanked.length" class="space-y-2">
              <li v-for="(item, index) in guardRanked" :key="item.id" class="flex flex-wrap items-center gap-x-1 rounded-xl bg-white px-2 py-1 dark:bg-slate-800">
                <span class="min-w-0 flex-1 basis-24 py-1">
                  <small class="block text-emerald-700 font-semibold dark:text-emerald-300">{{ index ? `备选 ${index}` : '首选' }}</small>
                  <b>{{ item.dog?.name || '暂不可用的宠物' }}</b>
                  <small v-if="guardBenefits(item.id)" class="block text-xs text-emerald-700 leading-normal dark:text-emerald-300">{{ guardBenefits(item.id) }}</small>
                  <span v-if="item.dog" class="travel-hint block">{{ dogStatus(item.dog) }}</span>
                </span>
                <div class="ml-auto flex items-center">
                  <button v-if="index > 0" type="button" :aria-label="`提前第 ${index + 1} 位看家宠物`" :disabled="busy" @click="moveGuard(index, -1)">
                    <span aria-hidden="true" class="i-carbon-arrow-up" /><span class="sr-only">提前</span>
                  </button>
                  <button v-if="index + 1 < guardRanked.length" type="button" :aria-label="`后移第 ${index + 1} 位看家宠物`" :disabled="busy" @click="moveGuard(index, 1)">
                    <span aria-hidden="true" class="i-carbon-arrow-down" /><span class="sr-only">后移</span>
                  </button>
                  <button type="button" :aria-label="`移除第 ${index + 1} 位看家宠物`" :disabled="busy" @click="moveGuard(index, 0)">
                    <span aria-hidden="true" class="i-carbon-close" /><span class="sr-only">取消看家优先</span>
                  </button>
                </div>
              </li>
            </ol>
            <div v-if="guardChoices.length" class="flex flex-wrap gap-2">
              <button v-for="row in guardChoices" :key="row.id" type="button" class="dog-choice bg-white px-3 text-xs dark:bg-slate-800" :disabled="busy || guardPriority.length >= 32" @click="addGuard(row.id)">
                <span aria-hidden="true" class="i-carbon-add align-middle text-emerald-600" /><span class="sr-only">看家选</span>{{ row.name }} · {{ dogStatus(row) }}
              </button>
            </div>
            <fieldset v-if="guardPriority.length && policy.rotateGuard" class="min-w-0">
              <legend class="mb-1 text-xs font-semibold">
                同一只宠物兼任时
              </legend>
              <div class="grid grid-cols-2 gap-1 rounded-xl bg-white/80 p-1 dark:bg-slate-900">
                <button
                  v-for="mode in [false, true]" :key="String(mode)" type="button" class="min-h-11 rounded-lg px-1 text-sm"
                  :aria-pressed="!!policy.travelFirst === mode" :disabled="busy"
                  :class="!!policy.travelFirst === mode ? 'bg-emerald-700 font-semibold text-white' : ''" @click="policy.travelFirst = mode"
                >
                  {{ mode ? '出游优先' : '看家优先' }}
                </button>
              </div>
              <p v-if="policy.travelFirst" class="mt-2 text-xs text-amber-900 leading-relaxed dark:text-amber-200">
                行囊就绪后，指定出游的守卫可先交班。若名单中没有备选能接班，可能整趟无人看家。出发失败或归来时自动恢复看家。
              </p>
              <p v-else class="travel-hint mt-2">
                首选留岗，其他宠物按出游顺序出发。名单内都不能上岗时保留当前守卫。
              </p>
            </fieldset>
            <p v-else class="travel-hint">
              {{ guardPriority.length ? '已暂停自动换岗，看家顺序仍保留。' : '选择宠物会启用自动换岗，保存后生效。留空时按原有出游顺序安排接班。' }}
            </p>
          </section>
        </div>

        <section :hidden="policyGroup !== 'social'" class="auto-block auto-stack" aria-label="同游与明信片托管" data-auto-pane="social">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h3 class="auto-title">
              同游与明信片
            </h3>
            <BaseButton variant="outline" :disabled="busy" @click="oneTouch">
              选中同游与互助
            </BaseButton>
          </div>
          <div class="social-controls">
            <BaseSwitch v-for="item in controls" :key="item.key" :model-value="policy[item.key]" :label="item.label" @update:model-value="setSocialControl(item.key, $event)" />
          </div>
          <fieldset v-if="policy.autoJoin && (policy.smart || policy.autoDepart)" class="min-w-0 rounded-xl bg-white p-3 space-y-3 dark:bg-slate-800">
            <legend class="px-1 text-sm font-semibold">
              出发前等候邀请
            </legend>
            <div class="flex flex-wrap gap-2">
              <button
                v-for="minutes in joinPresets" :key="minutes" type="button" class="min-h-10 rounded-xl px-3 text-xs font-medium" :aria-pressed="policy.joinWaitMinutes === minutes" :disabled="busy"
                :class="policy.joinWaitMinutes === minutes ? 'bg-teal-700 text-white' : 'bg-slate-100 text-slate-700 dark:bg-slate-700 dark:text-slate-200'"
                @click="policy.joinWaitMinutes = minutes"
              >
                {{ minutes ? `${minutes} 分钟` : '不等待' }}
              </button>
            </div>
            <p class="travel-hint">
              <template v-if="policy.joinList?.length === 0">
                名单为空，跳过等待。
              </template>
              <template v-else-if="policy.joinWaitMinutes">
                有空闲宠物时先匹配同游，每分钟检查一次。最多等 {{ policy.joinWaitMinutes }} 分钟，未匹配到合适邀请就按原设置单独出发。刷新不会延长等待。
              </template>
              <template v-else>
                优先匹配当前邀请，无匹配时直接按原设置出发。
              </template>
            </p>
          </fieldset>
          <p v-if="policy.autoJoin" class="travel-hint">
            接受邀请只需空闲宠物，不带食物和玩具，也不会购买补给。{{ !policy.smart && !policy.autoDepart ? '没有合适邀请就留在家里。' : '' }}
          </p>
          <p class="travel-hint">
            每趟最多自动邀请一位。指定好友可在新行程再次邀请。赠卡至少保留一张，求卡只选有多余卡的好友。
          </p>
          <div class="grid gap-2 rounded-xl bg-slate-50 p-3 dark:bg-slate-800">
            <label v-for="row in contactFilters" :key="row.key" class="flex items-center gap-2">
              <input type="checkbox" :checked="policy[row.key] != null" @change="policy[row.key] = policy[row.key] == null ? [] : null">
              {{ row.label }}仅限指定好友{{ policy[row.key] != null ? `（${policy[row.key]?.length}）` : '' }}
            </label>
            <template v-if="policy.inviteList != null || policy.joinList != null">
              <p class="travel-hint">
                空名单暂停对应自动操作。黑名单和免打扰仍生效，手动操作不受名单限制。
              </p>
              <BaseButton variant="outline" :disabled="busy || !!state?.starter" @click="readExtra('party')">
                {{ state?.starter ? '领取初始行囊后可选择好友' : '读取同游好友' }}
              </BaseButton>
              <p v-if="party?.quiet" class="travel-hint">
                免打扰时段结束后再读取名单。
              </p>
              <template v-else-if="party">
                <input v-model="searchContact" type="search" placeholder="搜索同游好友" aria-label="搜索同游好友">
                <div class="max-h-60 overflow-y-auto">
                  <p v-if="!contactOptions.length" class="travel-hint">
                    当前没有匹配的好友
                  </p>
                  <div v-for="person in contactOptions" :key="person.key" class="flex flex-wrap items-center gap-3 border-b border-slate-200 py-2 dark:border-slate-600">
                    <span class="min-w-0 flex-1 break-all">{{ person.name }} · Lv.{{ person.level }}</span>
                    <template v-for="row in contactFilters" :key="row.key">
                      <label v-if="policy[row.key] != null" class="flex items-center gap-1">
                        <input type="checkbox" :aria-label="`${row.label} ${person.name}`" :checked="policy[row.key]?.includes(person.key)" @change="toggleContact(row.key, person.key)">
                        {{ row.key === 'inviteList' ? '邀请' : '接受' }}
                      </label>
                    </template>
                  </div>
                </div>
              </template>
            </template>
          </div>
          <label>每日自动解锁上限（碎片）
            <input v-model.number="policy.dailyFragments" type="number" required min="0" max="1000000" inputmode="numeric" step="1">
            <span class="travel-hint">今日已用 {{ data.fragmentsSpent || 0 }} 枚 · 填 0 关闭 · 北京时间零点重置</span>
          </label>
        </section>

        <div :hidden="policyGroup !== 'supplies'" class="auto-stack" data-auto-pane="supplies">
          <section v-if="data.goldDay && !data.goldLocked" class="auto-note space-y-1">
            <h3 class="font-semibold">
              自动补给 · {{ data.goldDay }}（北京时间）
            </h3>
            <p>
              已占用 {{ amount(data.spent) }} 金币
              <span v-if="data.legacyGold"> · 其中旧记录 {{ amount(data.legacyGold) }} 金币未区分确认金额 · 更新后回执确认 {{ amount(data.confirmedGold ?? 0) }} 金币</span>
              <span v-else> · {{ data.confirmedGold == null ? '旧记录未区分确认金额' : `回执确认 ${amount(data.confirmedGold)} 金币` }}</span>
              <span v-if="pendingGold"> · 待核对 {{ amount(pendingGold) }} 金币</span>
            </p>
            <p class="travel-hint">
              个人智能出游的补购额度在零点重置。用库存出发、手动购买和游戏内消费均不计入。刷新行程可更新金额。
            </p>
          </section>
          <section v-if="policy.smart" class="auto-block space-y-3">
            <h3 class="auto-title">
              <span class="auto-icon"><span class="i-carbon-wallet" aria-hidden="true" /></span>
              补购额度
            </h3>
            <div class="space-y-2">
              <label>每日补给上限（金币）
                <input v-model.number="policy.dailyGold" type="number" required inputmode="numeric" min="0" max="1000000" step="1">
                <span class="travel-hint">填 0 仅用库存 · 北京时间零点重置</span>
              </label>
              <div class="flex flex-wrap gap-2" aria-label="补给额度快捷选择">
                <button v-for="cap in goldPresets" :key="cap" type="button" :aria-pressed="policy.dailyGold === cap" class="border border-slate-300 rounded-lg px-2 py-1 text-xs dark:border-slate-600" @click="policy.dailyGold = cap">
                  {{ cap ? amount(cap) : '仅用库存' }}
                </button>
              </div>
              <BaseSwitch
                :model-value="policy.buyForBetterRoute"
                :disabled="busy || stale || !!requestReview"
                label="为更优路线补购食物"
                @update:model-value="changeBetterRoute"
              />
              <p class="travel-hint">
                开启并确认后，个人智能托管可从下方名单按现价补足本趟缺少的份数，计入每日金币上限。指定的可用现货优先，静默时段不为更优路线额外购买。关闭立即保存。
              </p>
            </div>
          </section>
          <section v-else class="auto-block space-y-3">
            <h3 class="auto-title">
              当前只用库存
            </h3>
            <p class="auto-muted">
              智能托管可以按每日金币上限补充食物。单独使用自动出发时只消耗库存。
            </p>
            <button type="button" class="auto-button" @click="policyGroup = 'journey'">
              查看出行设置<span class="i-carbon-arrow-right" aria-hidden="true" />
            </button>
          </section>
          <div v-if="policy.smart && foodCatalog.length" class="auto-block auto-columns">
            <div class="space-y-2">
              <label>添加库存优先食物
                <select aria-label="添加库存优先食物" @change="addFood">
                  <option value="">请选择食物</option>
                  <option v-for="row in foodCatalog.filter(food => !policy.foodPriority?.includes(food.id))" :key="row.id" :value="row.id">
                    {{ row.name }} · {{ stockStatus(row.id) }}
                  </option>
                </select>
              </label>
              <ol class="space-y-2">
                <li v-for="(id, index) in policy.foodPriority" :key="id" class="flex flex-wrap items-center gap-2 text-sm">
                  <span>{{ index + 1 }}. {{ foodNames([id]) }} · {{ stockStatus(id) }}</span>
                  <BaseButton :disabled="index === 0" :aria-label="`上移${foodNames([id])}`" @click="moveFood(index, -1)">
                    上移
                  </BaseButton>
                  <BaseButton :disabled="index === (policy.foodPriority?.length ?? 0) - 1" :aria-label="`下移${foodNames([id])}`" @click="moveFood(index, 1)">
                    下移
                  </BaseButton>
                  <BaseButton :aria-label="`移除${foodNames([id])}`" @click="policy.foodPriority = policy.foodPriority?.filter(item => item !== id)">
                    移除
                  </BaseButton>
                </li>
              </ol>
              <p class="travel-hint">
                按顺序使用可用现货，优先项都用不了时按地图和图册选择。
              </p>
            </div>
          </div>
          <fieldset v-if="policy.smart" class="auto-block space-y-2">
            <legend class="px-1 font-semibold">
              允许金币补购的食物
            </legend>
            <div class="food-options">
              <label v-for="row in goldFoods" :key="row.id" class="food-check">
                <input type="checkbox" :aria-label="`补购${row.name}`" :checked="policy.buyFoodIds?.includes(row.id) ?? true" @change="toggleGoldFood(row.id)">
                {{ row.name }} · {{ stockStatus(row.id) }}
                <span v-if="state && !state.foods.find(food => food.id === row.id)?.order" class="travel-hint">· 暂无有效报价</span>
              </label>
            </div>
            <BaseButton v-if="policy.buyFoodIds?.length !== 0" @click="policy.buyFoodIds = []">
              仅用库存
            </BaseButton>
            <p class="travel-hint">
              个人自动补购只选勾选的食物。空名单仅用库存，不影响手动购买。
            </p>
          </fieldset>
        </div>

        <p v-if="error" class="auto-note is-cost" role="alert">
          {{ error }}
        </p>
        <footer class="auto-savebar">
          <span v-if="hasPolicyChanges" role="status" class="auto-pending">未保存</span>
          <span v-else class="auto-muted">一次保存全部分组</span>
          <button v-if="hasPolicyChanges" type="button" class="auto-button" :disabled="busy" @click="resetDraft(data.policy)">
            还原
          </button>
          <BaseButton :loading="busy" :disabled="stale || (!state && !data.unavailable && (policy.smart || policy.autoDepart || policy.autoRewards))" @click="reviewPolicy">
            保存游历设置
          </BaseButton>
        </footer>
      </fieldset>
    </div>
    <ConfirmModal
      :show="!!requestReview"
      :title="requestReview?.title"
      :message="requestReview?.text"
      :loading="busy || reviewSubmitting"
      :return-focus="requestReview?.returnFocus"
      @confirm="accept"
      @cancel="requestReview = null"
      @close="requestReview = null"
    />
  </section>
</template>

<style scoped>
.policy-panel .travel-hint {
  color: var(--auto-muted);
}
.policy-panel :is(input[type='number'], select) {
  border-color: var(--surface-border-strong);
  background-color: var(--input-bg);
}

.social-controls,
.food-options {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 20rem), 1fr));
  gap: 0.25rem 2rem;
}

.travel .food-options label.food-check {
  display: flex;
  gap: 0.65rem;
  align-items: center;
  min-height: 2.75rem;
  cursor: pointer;
}

.pet-slot {
  display: flex;
  flex-direction: column;
  min-width: 0;
  overflow-wrap: anywhere;
  padding: 1rem;
  border: 1px solid rgb(148 163 184 / 26%);
  border-radius: 1.1rem;
  background: linear-gradient(145deg, rgb(245 158 11 / 8%), transparent);
}
.pet-guard { border-color: rgb(16 185 129 / 45%); background: linear-gradient(135deg, rgb(16 185 129 / 16%), rgb(20 184 166 / 5%)); }
.pet-mark { font-size: 1.5rem; color: #ca8230; }
.pet-guard .pet-mark { color: #059669; }
.pet-switch { min-height: 2.75rem; font-size: .82rem; font-weight: 600; border-radius: .75rem; background: rgb(148 163 184 / 13%); }
.pet-switch:enabled:hover { background: rgb(16 185 129 / 20%); }
.pet-switch:disabled { opacity: .45; }

.travel {
  scroll-margin-top: 5rem;
  overflow-wrap: anywhere;
  container-type: inline-size;
}
.travel-hero {
  position: relative;
  isolation: isolate;
  color: #18493d;
  background: linear-gradient(108deg, #deefdc, #e4f5e9 39%, #fff5cf 85%);
  overflow: hidden;
}
.trail-art {
  position: absolute;
  inset: auto 0 0 auto;
  width: auto;
  height: 100%;
  max-width: 68%;
  z-index: -1;
}
.travel-reload:hover {
  background: white;
}
.travel-hint {
  font-size: 0.8rem;
  line-height: 1.6;
  color: #586878;
}
.guard-order li button {
  display: grid;
  place-items: center;
  width: 44px;
  min-height: 44px;
  border-radius: .75rem;
  font-size: 1.05rem;
}
.guard-order li button:enabled:hover { background: rgb(16 185 129 / 12%); }
.dog-choice {
  border: 1px solid var(--surface-border, #dce4e5);
  border-radius: 0.875rem;
  transition:
    border-color 0.18s,
    background-color 0.18s;
}
.dog-choice[aria-pressed='true'],
.dog-choice:enabled:hover {
  border-color: #28916c;
  background: #18af8310;
}
.travel :deep(button),
.travel :deep(label.inline-flex) {
  min-height: 44px;
}
.travel label:not(.inline-flex) {
  display: block;
  min-width: 0;
  font-size: 0.875rem;
}
.smart-trip {
  background: color-mix(in srgb, #21b384 8%, transparent);
  border: 1px solid color-mix(in srgb, #21b384 20%, transparent);
}
.travel select,
.travel input[type='number'] {
  display: block;
  width: 100%;
  min-height: 44px;
  margin-top: 0.25rem;
  padding: 0.4rem;
  border: 1px solid var(--surface-border, #cbd5e1);
  border-radius: 0.7rem;
  background-color: transparent;
  color: inherit;
}
.travel select:focus-visible,
.travel :deep(button:focus-visible) {
  outline: 2px solid #218d65;
  outline-offset: 2px;
}
:global(.dark .travel .travel-hint) {
  color: #bdccdb;
}
:global(.dark .travel select) {
  color-scheme: dark;
}
@container (max-width: 38rem) {
  .trail-art {
    height: auto;
    width: 70%;
    max-width: 280px;
    right: 0;
  }
  .travel-hero {
    background: linear-gradient(110deg, #e4f3df, #f7f7d4);
  }
}
@container (max-width: 29rem) {
  .trip-summary {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    column-gap: 0.5rem;
  }
  .trip-summary > div {
    display: contents;
  }
  .trip-summary dt {
    white-space: nowrap;
  }
  .travel-hero {
    min-height: 208px;
  }
  .trail-art {
    width: 72%;
    max-width: 244px;
    right: 0;
  }
}
</style>
