<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue'
import AutomationSections from '@/components/ui/AutomationSections.vue'
import BaseButton from '@/components/ui/BaseButton.vue'

const props = defineProps<{ automation: any, state: any, shops: Record<string, any>, loading: boolean, optionsError: string, saving: boolean, policyError: string }>()
const emit = defineEmits<{ save: [policy: Record<string, any>], retryPolicy: [], load: [shopId: string, force?: boolean] }>()
const draft = ref<Record<string, any>>({})
const shineGoalNoteId = useId()
const section = ref('daily')
const baseline = ref('')
const dirty = computed(() => !!props.automation && JSON.stringify(draft.value) !== baseline.value)
watch(() => props.automation?.revision, () => {
  const value = props.automation
  draft.value = value
    ? {
        ...value.policy,
        upgradeAdditional: (value.policy.upgradeAdditional || []).map((row: any) => ({ ...row })),
        marketItemIds: [...(value.policy.marketItemIds || [])],
        marketAllGoods: value.policy.marketAllGoods === true,
        marketDungReserve: value.policy.marketDungReserve ?? 0,
        marketTicketReserve: value.policy.marketTicketReserve ?? 0,
        marketPineReserve: value.policy.marketPineReserve ?? 0,
        mosquitoDailyLimit: value.policy.mosquitoDailyLimit ?? 0,
        smartFeed: value.policy.smartFeed === true,
        smartFeedThreshold: value.policy.smartFeedThreshold ?? 0,
        mallGift: value.policy.mallGift === true,
        albumRewards: value.policy.albumRewards === true,
        canStage: value.policy.canStage || '',
        canBucketIds: [...(value.policy.canBucketIds ?? (value.policy.canBucketId ? [value.policy.canBucketId] : []))],
        canRanchId: value.policy.canRanchId || '',
        canAdditional: (value.policy.canAdditional || []).map((row: CanRoom) => ({ ...row })),
        canDailyMinutes: value.policy.canDailyMinutes ?? 0,
        canRefillDailyLimit: value.policy.canRefillDailyLimit ?? 0,
        canOrdinaryReserveMinutes: value.policy.canBucketIds == null && value.policy.canBucketId === '7003'
          ? value.policy.canReserveMinutes ?? 0
          : value.policy.canOrdinaryReserveMinutes ?? 0,
        canOrganicReserveMinutes: value.policy.canBucketIds == null && value.policy.canBucketId === '7004'
          ? value.policy.canReserveMinutes ?? 0
          : value.policy.canOrganicReserveMinutes ?? 0,
        canOrdinaryRefillReserve: value.policy.canBucketIds == null && value.policy.canBucketId === '7003'
          ? value.policy.canRefillReserve ?? 0
          : value.policy.canOrdinaryRefillReserve ?? 0,
        canOrganicRefillReserve: value.policy.canBucketIds == null && value.policy.canBucketId === '7004'
          ? value.policy.canRefillReserve ?? 0
          : value.policy.canOrganicRefillReserve ?? 0,
      }
    : {}
  baseline.value = JSON.stringify(draft.value)
  if (section.value === 'shine' && draft.value.shineResearch === undefined)
    section.value = 'daily'
}, { immediate: true })
const followMosquitoQuota = computed({
  get: () => draft.value.mosquitoDailyLimit === 0,
  set: (follow: boolean) => {
    draft.value.mosquitoDailyLimit = follow ? 0 : (props.automation?.policy?.mosquitoDailyLimit || 1)
  },
})
const opened = ref(false)
watch([opened, () => draft.value.shopId], ([open, id]) => {
  if (open && id)
    emit('load', String(id))
})
const cubChoices = computed(() => {
  const choices = new Map<string, { id: string, name: string, type: number, count: bigint, sold: boolean }>()
  for (const cub of props.state?.cubs || []) {
    const row = choices.get(cub.id) || { id: cub.id, name: cub.name, type: cub.husbandryType, count: 0n, sold: false }
    if (!cub.locked)
      row.count += BigInt(cub.count)
    choices.set(row.id, row)
  }
  for (const good of props.shops['5']?.goods || []) {
    if (!good.available || !good.animal || !good.reward)
      continue
    const id = String(good.reward.id)
    const row = choices.get(id) || { id, name: good.reward.name, type: good.animal.husbandry_type === '窝' ? 1 : 2, count: 0n, sold: false }
    row.sold = true
    choices.set(id, row)
  }
  return [...choices.values()].filter(row => row.count > 0n || row.sold)
})
const selectedCub = computed(() => cubChoices.value.find(row => row.id === draft.value.cubId))
const rooms = computed(() => (props.state?.facilities || []).filter((row: any) =>
  row.active && row.ranch && (!selectedCub.value || row.ranch.husbandryType === selectedCub.value.type)))
const canRooms = computed<{ id: string, name: string, level: number }[]>(() =>
  (props.state?.facilities || []).filter((row: any) => row.active && row.ranch && [6, 7].includes(row.moduleType)))
interface CanRoom {
  ranchId: string
  stage: number | ''
}
const canStages = ['幼崽期', '成长期', '生产期', '成熟期']
const savedCanRoom = computed(() => canRooms.value.find(row => row.id === draft.value.canRanchId))
const extraCanRooms = computed<CanRoom[]>(() => draft.value.canAdditional || [])
function chosenRoom(id: string, except = -1) {
  return (except !== -1 && draft.value.canRanchId === id)
    || extraCanRooms.value.some((row, i) => i !== except && row.ranchId === id)
}
const freeCanRooms = computed(() => canRooms.value.filter(room => room.id !== draft.value.canRanchId && !chosenRoom(room.id)))
function addCanRoom(all = false) {
  const rooms = freeCanRooms.value.slice(0, all ? 15 - extraCanRooms.value.length : 1)
  if (!draft.value.canRanchId || !draft.value.canStage || extraCanRooms.value.length >= 15)
    return
  for (const room of rooms)
    draft.value.canAdditional.push({ ranchId: room.id, stage: draft.value.canStage })
}
function removeFirstCanRoom() {
  const next = draft.value.canAdditional.shift()
  if (next) {
    draft.value.canRanchId = next.ranchId
    draft.value.canStage = next.stage
  }
}
function hasCanRoom(id: string) {
  return canRooms.value.some(row => row.id === id)
}
const canBuckets = [
  { id: '7003', name: '普通罐头（无机）', minutes: 'canOrdinaryReserveMinutes', items: 'canOrdinaryRefillReserve' },
  { id: '7004', name: '有机罐头', minutes: 'canOrganicReserveMinutes', items: 'canOrganicRefillReserve' },
]
const chosenCanBuckets = computed(() => canBuckets.filter(bucket => draft.value.canBucketIds?.includes(bucket.id)))
const canUsage = computed(() => {
  let seconds = 0n
  let refills = 0n
  for (const [key, value] of Object.entries(props.automation?.usage || {})) {
    if (key.startsWith('feedCan:'))
      seconds += BigInt(String(value))
    if (key.startsWith('fillCan:'))
      refills += BigInt(String(value))
  }
  return `今日已占用 ${seconds / 60n} 分 ${seconds % 60n} 秒，补罐 ${refills} 件`
})
const upgradeFacilities = computed(() => (props.state?.facilities || []).filter((row: any) =>
  row.active && [6, 7, 8].includes(row.moduleType) && Number.isInteger(row.maxLevel)))
const upgradeFacility = computed(() => upgradeFacilities.value.find((row: any) => row.id === draft.value.upgradeFacilityId))
function availableLevels(facility: any, targetLevel: number) {
  if (!facility)
    return []
  const first = Math.max(2, Math.min(facility.level + 1, targetLevel || facility.level + 1))
  return Array.from({ length: Math.max(0, facility.maxLevel - first + 1) }, (_, offset) => first + offset)
}
const upgradeLevels = computed(() => availableLevels(upgradeFacility.value, draft.value.upgradeTargetLevel))
function upgradeById(id: string) {
  return upgradeFacilities.value.find((row: any) => row.id === id)
}
function chosenUpgrade(id: string, except = -1) {
  return (except >= 0 && draft.value.upgradeFacilityId === id)
    || draft.value.upgradeAdditional.some((item: any, i: number) => i !== except && item.facilityId === id)
}
const extraFacilities = computed<{ facilityId: string, targetLevel: number }[]>(() => draft.value.upgradeAdditional || [])
const moreUpgrades = computed(() => draft.value.upgradeAdditional?.length < 15
  && upgradeFacilities.value.some((row: any) => row.level < row.maxLevel && row.id !== draft.value.upgradeFacilityId && !chosenUpgrade(row.id)))
const upgradePending = computed(() => props.state?.upgradePending ?? props.automation?.upgradePending)
const giantStock = computed(() => {
  const counts = { coop: 0n, shed: 0n }
  for (const cub of props.state?.cubs || []) {
    if (!cub.giantCub || cub.locked)
      continue
    if (cub.husbandryType === 1)
      counts.coop += BigInt(cub.count)
    else if (cub.husbandryType === 2)
      counts.shed += BigInt(cub.count)
  }
  return counts
})
const market = computed(() => props.shops['7'])
function marketRewardName(reward: { id: string, name: string }) {
  return reward.name === `物品${reward.id}` ? '未命名商品' : reward.name
}
const marketChoices = computed(() => {
  const items = new Map([['80011', '有机化肥(1小时)'], ['80012', '有机化肥(4小时)'], ['80013', '有机化肥(8小时)']])
  for (const card of market.value?.goods || [])
    items.set(card.reward.id, marketRewardName(card.reward))
  for (const id of draft.value.marketItemIds || []) {
    if (!items.has(id))
      items.set(id, '已选物品（本轮未上架）')
  }
  return [...items].map(([id, name]) => ({ id, name }))
})
const marketRate = computed({
  get: () => draft.value.marketDiscount / 10,
  set: (v: number) => { draft.value.marketDiscount = Math.round(v * 10) },
})
const marketLimits = [
  { key: 'marketDungLimit', reserve: 'marketDungReserve', name: '便便', id: '7002' },
  { key: 'marketTicketLimit', reserve: 'marketTicketReserve', name: '金券', id: '1007' },
  { key: 'marketPineLimit', reserve: 'marketPineReserve', name: '松果', id: '1008' },
]
const marketFunds = computed(() => marketLimits.flatMap(({ id, key, reserve, name }) => {
  const wallet = market.value?.wallets?.find((row: any) => row.id === id)
  if (!wallet || !market.value?.goods?.some((card: any) => card.terms.currency === id))
    return []
  const allowance = draft.value[key]
  const usage = props.automation?.usage?.['exchange:' + id] ?? '0'
  const retained = draft.value.marketAllGoods ? draft.value[reserve] : 0
  if (![retained, allowance].every(v => Number.isSafeInteger(v) && v >= 0)
    || ![wallet.available, usage].every(v => /^\d{1,19}$/.test(String(v))))
    return []
  const budget = BigInt(allowance) - BigInt(usage)
  const balance = BigInt(wallet.available) - BigInt(retained)
  return [{ id, name, allowance, budget, balance, wallet, retained }]
}))

// This is a per-listing ceiling, not a reservation. The service selects
// one live offer, checks its price and re-reads the wallet before paying.
const marketRows = computed(() => (market.value?.goods || []).map((card: any) => {
  const t = card.terms
  const p = draft.value
  const funds = marketFunds.value.find(row => row.id === t.currency)
  const row = (label: string, active = false) => ({ card, label, active })
  if (card.held)
    return row(card.held === 'confirmed' ? '本轮已兑换' : '结果待核对，本轮不重试')
  if (t.remaining === '0')
    return row('本轮售罄')
  if (!p.marketAllGoods && card.rewardHeld)
    return row('同奖励本轮已提交')
  if (t.permitted === false)
    return row('条件未满足')
  if (!p.marketAllGoods && !p.marketItemIds?.includes(card.reward.id))
    return row('未选择')
  if (!funds || !Number.isSafeInteger(p.marketPerItem) || !Number.isSafeInteger(p.marketDiscount)
    || !/^[1-9]\d{0,18}$/.test(t.price) || !/^[1-9]\d{0,18}$/.test(t.base))
    return row('核对余额和设置')
  const price = BigInt(t.price)
  if (price * 100n > BigInt(t.base) * BigInt(p.marketDiscount))
    return row('超过折扣上限')
  if (!funds.allowance)
    return row('未开通' + funds.name + '额度')
  if (funds.budget < price)
    return row(funds.name + (funds.budget <= 0n ? '额度已用完' : '额度不足'))
  if (funds.balance < price)
    return row(funds.retained ? '保留后余额不足' : funds.name + '可用不足')
  const quantity = Math.min(p.marketPerItem, Number(t.remaining ?? p.marketPerItem),
    Number(funds.budget / price), Number(funds.balance / price))
  return quantity > 0 ? row('单项可兑 ' + quantity + ' 份', true) : row('检查份数上限')
}))

const marketConfigured = computed(() => (draft.value.marketAllGoods || draft.value.marketItemIds?.length)
  && marketLimits.some(item => draft.value[item.key] > 0))
function previewMarket(checked: boolean) {
  if (checked)
    emit('load', '7', true)
}
function includeFullPrice() {
  draft.value.marketDiscount = 100
  draft.value.marketPerItem = 99
}
const catalogue = computed(() => props.shops[draft.value.shopId]?.goods)
const goods = computed(() => (catalogue.value || []).filter((row: any) => row.available && row.price))
const selectedGood = computed(() => goods.value.find((row: any) => row.id === draft.value.goodsId))
const stocking = computed(() => draft.value.stockCoop || draft.value.stockShed)
const manualStockBudget = computed(() => stocking.value && draft.value.stockBudgetMode === 'manual')
function managedRoom(type?: number) {
  if (type === 1 && draft.value.stockCoop)
    return '窝'
  if (type === 2 && draft.value.stockShed)
    return '棚'
  return ''
}
const placeOwner = computed(() => managedRoom(props.automation?.targetTypes?.cubs?.[draft.value.cubId] ?? selectedCub.value?.type))
const buyOwner = computed(() => {
  const itemId = selectedGood.value?.reward?.id
  return managedRoom(props.automation?.targetTypes?.goods?.[draft.value.goodsId] ?? cubChoices.value.find(row => row.id === itemId)?.type)
})
const fixedPlacement = computed(() => draft.value.placeEnabled && !placeOwner.value)
const managesGrass = computed(() => draft.value.smartFeed || draft.value.growGrass)
const forageBudget = computed(() => {
  const amount = draft.value.grassSeedDailyGold
  if (!Number.isSafeInteger(amount) || amount < 0)
    return '请填写非负整数作为每日购种预算'
  if (amount === 0)
    return '只用库存种子，不花金币购种'
  if (props.automation?.forageOrderPending)
    return ''
  const used = Number(props.automation?.usage?.['forage:1001'] ?? 0)
  if (!Number.isSafeInteger(used) || used < 0)
    return '当日购种用量尚未读到'
  const left = Math.max(0, amount - used)
  return left ? `当日购种预算余 ${left} 金币` : '今日购种预算已用完，只用库存种子'
})
const feedPurchaseOwned = computed(() => managesGrass.value
  && draft.value.shopId === '6' && draft.value.goodsId === '10001')
const fixedPurchase = computed(() => draft.value.buyEnabled && !buyOwner.value && !feedPurchaseOwned.value)
const manualPlacement = computed(() => manualStockBudget.value || fixedPlacement.value)
const manualPurchase = computed(() => (manualStockBudget.value && draft.value.buyMissingCubs) || fixedPurchase.value)
function toggleSmartStock(checked: boolean) {
  draft.value.stockCoop = checked
  draft.value.stockShed = checked
  if (checked)
    draft.value.enabled = true
}
function changeStockBudget(manual: boolean) {
  draft.value.stockBudgetMode = manual ? 'manual' : 'live'
}
function changeCub(id: string) {
  draft.value.cubId = id
  if (!rooms.value.some((row: any) => row.id === draft.value.ranchId))
    draft.value.ranchId = ''
}
function changeShop(id: string) {
  draft.value.shopId = id
  draft.value.goodsId = ''
}
function changeGood(id: string) {
  draft.value.goodsId = id
  if (selectedGood.value)
    draft.value.currencyId = selectedGood.value.price.id
}
function changeShineGoal(event: Event) {
  const value = (event.target as HTMLSelectElement).value
  draft.value.shineCollectSet = value === 'collect'
  draft.value.shineAnimal = draft.value.shineCollectSet ? '' : value
}
function suggestShine() {
  Object.assign(draft.value, {
    enabled: true, shineResearch: true, shineRaise: true, shineDisplay: true, harvest: true, produce: true,
    shinePineLimit: draft.value.shinePineLimit || 1000, shineTicketLimit: draft.value.shineTicketLimit || 6000,
    shineCollectSet: !draft.value.shineAnimal, shineCouponLimit: 0,
  })
}
const shineLimits = [
  ['shinePineLimit', '每日松果上限'], ['shineTicketLimit', '每日金券上限'],
  ['shinePineReserve', '保留松果'], ['shineTicketReserve', '保留金券'],
  ['shineCouponLimit', '每日额外点券上限'],
] as const
function save() {
  const policy = { ...draft.value }
  if (!policy.canEnabled) {
    policy.canRefill = false
    policy.canAdditional = policy.canRanchId && policy.canStage
      ? policy.canAdditional.filter((row: CanRoom) => row.ranchId && row.stage)
      : []
  }
  const hiddenFields = []
  if (!policy.canEnabled)
    hiddenFields.push('canStage', 'canDailyMinutes')
  if (!policy.canRefill)
    hiddenFields.push('canRefillDailyLimit')
  for (const bucket of canBuckets) {
    if (!policy.canEnabled || !policy.canBucketIds.includes(bucket.id))
      hiddenFields.push(bucket.minutes, bucket.items)
    else if (!policy.canRefill)
      hiddenFields.push(bucket.items)
  }
  if (!policy.marketEnabled || !policy.marketAllGoods)
    hiddenFields.push(...marketLimits.map(item => item.reserve))
  for (const key of hiddenFields) {
    if (!Number.isInteger(policy[key]) || policy[key] < 0 || policy[key] > 1000000000)
      policy[key] = props.automation?.policy[key] ?? 0
  }
  if ((!policy.smartFeed || policy.growGrass) && (!Number.isInteger(policy.smartFeedThreshold)
    || policy.smartFeedThreshold < 0 || policy.smartFeedThreshold > 1000000000)) {
    policy.smartFeedThreshold = props.automation?.policy.smartFeedThreshold ?? 0
  }
  if (!policy.upgradeEnabled)
    policy.upgradeAdditional = policy.upgradeAdditional.filter((row: any) => row.facilityId && row.targetLevel)
  if (feedPurchaseOwned.value && (!Number.isInteger(policy.purchaseCount) || policy.purchaseCount < 1 || policy.purchaseCount > 99))
    policy.purchaseCount = props.automation?.policy?.purchaseCount ?? 1
  emit('save', policy)
}
// A browser checks every control in document order, even in a closed section.
// Reveal only the first error, then let the browser show its validation message.
function revealInvalidField(event: Event) {
  const field = event.target as HTMLInputElement | HTMLSelectElement
  const first = field.form?.querySelector('input:invalid, select:invalid, textarea:invalid')
  if (first && first !== field) {
    event.preventDefault()
    return
  }
  const pane = field.closest<HTMLElement>('[data-auto-pane]')
  const closed = field.closest<HTMLDetailsElement>('details:not([open])')
  if (!pane?.hidden && !closed)
    return
  event.preventDefault()
  if (pane?.dataset.autoPane)
    section.value = pane.dataset.autoPane
  if (closed)
    closed.open = true
  void nextTick(() => {
    if (field.isConnected && field.getClientRects().length && !field.validity.valid) {
      field.focus()
      field.reportValidity()
    }
  })
}

const dailyActions = [
  { key: 'harvest', name: '自动收获' },
  { key: 'produce', name: '自动生产' },
  { key: 'clean', name: '自动清理' },
]
const incomeActions = [
  { key: 'tasks', name: '领取普通任务奖励' },
  { key: 'mallGift', name: '领取免费每日礼包' },
  { key: 'albumRewards', name: '领取五色图鉴等级奖励' },
  { key: 'eggSale', name: '自动出售鸡蛋完成任务（只卖还差的数量）' },
  { key: 'sellProducts', name: '自动出售剩余可售产物' },
]
const friendActions = [
  { key: 'friendSteal', name: '自动偷取好友牧场产物' },
  { key: 'friendClean', name: '自动帮好友清理牧场' },
  { key: 'friendMosquito', name: '自动在指定好友牧场放蚊子' },
]
const sections = computed(() => {
  const p = draft.value
  const chosen = (list: { key: string }[]) => list.filter(a => p[a.key]).length
  const nav = [
    { key: 'daily', label: '日常', icon: 'i-carbon-calendar', detail: `收获与奖励 · ${chosen(dailyActions) + chosen(incomeActions)}/${dailyActions.length + incomeActions.length}` },
    { key: 'supplies', label: '养殖', icon: 'i-carbon-sprout', detail: '补栏与供草' },
    { key: 'cans', label: '罐头', icon: 'i-carbon-timer', detail: p.canEnabled && p.canRanchId ? `${1 + extraCanRooms.value.length} 处加速` : '栏舍加速' },
    { key: 'friends', label: '好友', icon: 'i-carbon-user-multiple', detail: `互动 · ${chosen(friendActions)}/${friendActions.length}` },
  ]
  if (p.shineResearch !== undefined)
    nav.push({ key: 'shine', label: '闪耀', icon: 'i-carbon-star', detail: '培育与展示' })
  nav.push({ key: 'market', label: '经营', icon: 'i-carbon-store', detail: '集市与升级' })
  return nav
})

function showShine() {
  if (draft.value.shineResearch !== undefined)
    section.value = 'shine'
}

function showFeed() {
  section.value = 'supplies'
}

defineExpose({ showShine, showFeed })
</script>

<template>
  <details class="ranch-automation auto-surface" @toggle="opened = ($event.currentTarget as HTMLDetailsElement).open">
    <summary class="automation-heading">
      <span aria-hidden="true" class="automation-icon"><span class="i-carbon-settings-adjust" /></span>
      <span class="automation-title">牧场自动化</span>
      <span v-if="dirty" class="auto-pending">未保存</span>
      <span v-else-if="automation" class="automation-status" :class="{ 'is-on': automation.policy.enabled }">
        {{ automation.policy.enabled ? '已启用' : '未启用' }}
      </span>
      <span aria-hidden="true" class="automation-chevron i-carbon-chevron-down" />
    </summary>

    <form v-if="automation" class="automation-form" @invalid.capture="revealInvalidField" @submit.prevent="save">
      <div class="automation-master">
        <label class="automation-control">
          <input v-model="draft.enabled" class="automation-switch" type="checkbox" role="switch">
          <span>启用牧场自动化</span>
        </label>
        <p class="automation-note">
          {{ draft.enabled ? '跟随农场巡查，生产、成熟或缺草时提前检查。' : '关闭后暂停牧场托管，保留各组设置。' }}
        </p>
      </div>

      <AutomationSections v-model="section" :sections="sections" scope="ranch" label="牧场自动化分组" />

      <div :hidden="section !== 'daily'" class="auto-columns" data-auto-pane="daily">
        <section class="auto-block">
          <h4 class="auto-title auto-heading">
            <span class="auto-icon"><span class="i-carbon-calendar" aria-hidden="true" /></span>
            日常管理
          </h4>
          <div class="auto-list">
            <label v-for="action in dailyActions" :key="action.key" class="automation-control action-row">
              <input v-model="draft[action.key]" type="checkbox" role="switch" class="automation-switch"><span>{{ action.name }}</span>
            </label>
          </div>
          <p v-if="draft.harvest" class="auto-note mt-3">
            自动收获也会逐个领取展示位的闪耀礼包，存入牧场背包。按产出时间检查，静默结束后补领。不会自动开包或出售礼包。
          </p>
        </section>
        <section class="auto-block">
          <h4 class="auto-title auto-heading">
            <span class="auto-icon"><span class="i-carbon-gift" aria-hidden="true" /></span>
            奖励与出售
          </h4>
          <div class="auto-list">
            <label v-for="action in incomeActions" :key="action.key" class="automation-control action-row">
              <input v-model="draft[action.key]" type="checkbox" role="switch" class="automation-switch"><span>{{ action.name }}</span>
            </label>
          </div>
        </section>
      </div>

      <div :hidden="section !== 'supplies'" class="auto-stack" data-auto-pane="supplies">
        <div class="automation-cards">
          <section class="automation-card automation-stock-card" aria-label="智能补栏">
            <div class="automation-card-heading">
              <span class="automation-icon" aria-hidden="true"><span class="i-carbon-agriculture-analytics" /></span>
              <label class="automation-control automation-card-toggle">
                <input
                  :checked="stocking" class="automation-switch" type="checkbox" role="switch"
                  @change="toggleSmartStock(($event.target as HTMLInputElement).checked)"
                >
                <span>智能补栏</span>
              </label>
            </div>
            <p class="automation-card-copy">
              {{ draft.useGiantCubs ? '巨大幼崽优先，同类优先最高等级。' : '先放养背包里匹配的普通幼崽，优先最高等级。' }}{{ draft.buyMissingCubs ? '库存不足时按空位、余额和限购补购。' : '当前只用库存。' }}
            </p>
            <p v-if="!draft.enabled && !stocking" class="automation-note">
              开启补栏时会同时启用牧场自动化。
            </p>
            <label class="automation-control">
              <input v-model="draft.useGiantCubs" type="checkbox" :disabled="!stocking">
              <span>优先放养仓库中的巨大幼崽</span>
            </label>
            <p v-if="giantStock.coop || giantStock.shed" class="automation-note">
              未锁定的巨大幼崽 · 窝 {{ giantStock.coop }} 只 · 棚 {{ giantStock.shed }} 只
            </p>
            <p v-if="stocking && draft.useGiantCubs" class="automation-note">
              只放养与栏舍匹配的巨大幼崽。普通幼崽随后补位，补购只买普通幼崽。
            </p>
            <p v-if="stocking && (!draft.stockCoop || !draft.stockShed)" class="automation-note">
              当前仅管理{{ draft.stockCoop ? '窝' : '棚' }}。
            </p>
            <div v-if="(draft.placeEnabled && placeOwner) || (draft.buyEnabled && buyOwner)" class="automation-notice" role="status">
              <p v-if="draft.placeEnabled && placeOwner">
                智能补栏已接管{{ placeOwner }}，指定放养规则暂停。
              </p>
              <p v-if="draft.buyEnabled && buyOwner">
                智能补栏已接管{{ buyOwner }}，指定幼崽购买规则暂停。
              </p>
            </div>
            <details class="automation-disclosure automation-stock-options">
              <summary>
                <span>调整补栏范围与额度</span><span aria-hidden="true" class="automation-chevron i-carbon-chevron-down" />
              </summary>
              <div class="automation-disclosure-content">
                <div class="automation-grid">
                  <label class="automation-control"><input v-model="draft.stockCoop" type="checkbox"><span>补齐窝</span></label>
                  <label class="automation-control"><input v-model="draft.stockShed" type="checkbox"><span>补齐棚</span></label>
                </div>
                <label class="automation-control"><input v-model="draft.buyMissingCubs" type="checkbox" :disabled="!stocking"><span>库存不足时补购幼崽</span></label>
                <label v-if="stocking" class="automation-control">
                  <input :checked="manualStockBudget" type="checkbox" @change="changeStockBudget(($event.target as HTMLInputElement).checked)">
                  <span>手动设置补齐额度</span>
                </label>
                <p class="automation-note">
                  栏舍已满、未解锁或状态不明时暂停补齐。
                </p>
              </div>
            </details>
          </section>

          <section class="automation-card automation-feed-card" data-feed-settings tabindex="-1" aria-label="智能供草">
            <div class="automation-card-heading">
              <span class="automation-icon" aria-hidden="true"><span class="i-carbon-sprout" /></span>
              <label class="automation-control automation-card-toggle">
                <input v-model="draft.smartFeed" class="automation-switch" type="checkbox" role="switch" name="smartFeed">
                <span>智能供草</span>
              </label>
            </div>
            <template v-if="!draft.growGrass">
              <label v-if="draft.smartFeed" class="automation-field">
                <span>余草不超过多少份时补满</span>
                <input v-model.number="draft.smartFeedThreshold" type="number" min="0" max="1000000000" step="1" required>
              </label>
              <p class="automation-card-copy">
                有动物时，按每台牧草机的余量判断。填 0 表示用空再补，填 20 表示剩 20 份或更少就补满。库存不足时用金券补购缺口，余额或商店额度不足时先投喂已有的牧草。
              </p>
            </template>
            <label class="automation-control automation-card-toggle">
              <input v-model="draft.growGrass" class="automation-switch" type="checkbox" role="switch">
              <span>农场自种牧草并自动补草</span>
            </label>
            <template v-if="draft.growGrass">
              <p class="automation-note">
                请开启农场自动种植和收获。有动物时合计未锁定牧草与机内余草，低于起种量后用空地补种，达到停止量后停种。
                先用库存种子，金币上限为 0 时不补购。
              </p>
              <div class="automation-config-grid">
                <label class="automation-field"><span>低于多少起种</span>
                  <input v-model.number="draft.grassLow" type="number" min="1" max="999999999" required>
                </label>
                <label class="automation-field"><span>达到多少停种</span>
                  <input v-model.number="draft.grassTarget" type="number" :min="draft.grassLow + 1" max="1000000000" required>
                </label>
                <label class="automation-field"><span>最多同时种几块</span>
                  <input v-model.number="draft.grassMaxPlots" type="number" min="1" max="99" required>
                </label>
                <label class="automation-field"><span>每日购种金币上限</span>
                  <input v-model.number="draft.grassSeedDailyGold" name="grassSeedDailyGold" type="number" min="0" max="1000000000" required>
                </label>
              </div>
              <p class="automation-note">
                预计每块 20 份，约 10 分钟成熟。遵守四格预留、限定土地和跳过名单。收获后按机器剩余容量添加，暂停用金券购买成品牧草。
              </p>
              <div class="auto-note" :class="{ 'is-cost': draft.grassSeedDailyGold > 0 }" role="status">
                <p v-if="automation.forage?.ready">
                  上次储备 {{ automation.forage.stored }} 份 · {{ automation.forage.active ? '达到补种条件' : '暂不补种' }}
                </p>
                <p v-if="forageBudget">
                  {{ forageBudget }}
                </p>
                <p v-if="automation.usage?.['forage:1001']">
                  今日购种已占用 {{ automation.usage['forage:1001'] }} 金币
                </p>
              </div>
              <p v-if="automation.forageOrderPending" class="automation-notice" role="status">
                购种结果待核对，今天暂停补购，仍可使用已确认的库存种子。
              </p>
            </template>
            <p v-if="managesGrass" class="automation-notice" role="status">
              库存补草规则暂停，指定购买牧草也会暂停。关闭智能供草和自种牧草后恢复已启用且配置完整的规则。
            </p>
            <p v-if="managesGrass && !draft.enabled" class="automation-note">
              启用牧场自动化后才会供草。
            </p>
            <details class="automation-disclosure automation-grass-rules">
              <summary>
                <span>库存补草规则</span><span aria-hidden="true" class="automation-chevron i-carbon-chevron-down" />
              </summary>
              <div class="automation-disclosure-content">
                <label class="automation-control">
                  <input v-model="draft.grassEnabled" type="checkbox"><span>牧草机用空后使用库存补草</span>
                </label>
                <div class="automation-grid">
                  <label class="automation-field"><span>每日最多使用</span><input v-model.number="draft.grassDailyLimit" type="number" min="0" max="1000000000" :required="draft.grassEnabled && !managesGrass"></label>
                  <label class="automation-field"><span>至少保留牧草</span><input v-model.number="draft.grassReserve" type="number" min="0" max="1000000000" :required="draft.grassEnabled && !managesGrass"></label>
                </div>
              </div>
            </details>
          </section>
        </div>
        <div class="automation-rule-list">
          <details class="automation-disclosure automation-fixed-rules">
            <summary>
              <span>指定放养与购买规则</span><span aria-hidden="true" class="automation-chevron i-carbon-chevron-down" />
            </summary>
            <div class="automation-disclosure-content automation-config-grid">
              <fieldset class="automation-rule">
                <legend>指定放养</legend>
                <label class="automation-control"><input v-model="draft.placeEnabled" type="checkbox"><span>使用库存自动放养</span></label>
                <label class="automation-field"><span>放养幼崽</span>
                  <select :value="draft.cubId" @change="changeCub(($event.target as HTMLSelectElement).value)">
                    <option value="">{{ cubChoices.length ? '选择幼崽' : (loading ? '正在读取幼崽…' : state ? '暂无可选幼崽' : '请刷新库存') }}</option>
                    <option v-if="draft.cubId && !selectedCub" :value="draft.cubId">已保存的幼崽（当前不可用）</option>
                    <option v-for="cub in cubChoices" :key="cub.id" :value="cub.id">{{ cub.name }} · 可用 {{ cub.count }}{{ cub.count === 0n ? '（补货后放养）' : '' }}</option>
                  </select>
                </label>
                <p v-if="state && !cubChoices.some(cub => cub.count > 0n)" class="automation-note">
                  可先选商店幼崽，有库存和空位后才会放养。
                </p>
                <label class="automation-field"><span>栏舍</span>
                  <select v-model="draft.ranchId">
                    <option value="">{{ rooms.length ? '选择栏舍' : state ? '没有匹配的已启用栏舍' : '请刷新栏舍' }}</option>
                    <option v-if="draft.ranchId && !rooms.some((room: any) => room.id === draft.ranchId)" :value="draft.ranchId">已保存的栏舍（当前不可用）</option>
                    <option v-for="room in rooms" :key="room.id" :value="room.id">{{ room.name }} · {{ room.ranch.count }}/{{ room.ranch.capacity }}{{ room.ranch.count >= room.ranch.capacity ? '（已满）' : '' }}</option>
                  </select>
                </label>
              </fieldset>
              <fieldset class="automation-rule">
                <legend>指定购买</legend>
                <label class="automation-control"><input v-model="draft.buyEnabled" type="checkbox"><span>自动购买指定商品</span></label>
                <label class="automation-field"><span>商店</span><select :value="draft.shopId" @change="changeShop(($event.target as HTMLSelectElement).value)"><option value="5">幼崽商店</option><option value="6">饲料商店</option></select></label>
                <label class="automation-field"><span>商品</span>
                  <select :value="draft.goodsId" @change="changeGood(($event.target as HTMLSelectElement).value)">
                    <option value="">{{ goods.length ? '选择商品' : loading ? '正在读取商品…' : catalogue ? '当前没有可购商品' : '请刷新商店' }}</option>
                    <option v-if="draft.goodsId && !selectedGood" :value="draft.goodsId">已保存的商品（当前不可用）</option>
                    <option v-for="good in goods" :key="good.id" :value="good.id">{{ good.reward.name }} · {{ good.price.name }} × {{ good.price.count }}</option>
                  </select>
                </label>
                <label class="automation-field"><span>单次购买数量</span>
                  <input v-model.number="draft.purchaseCount" type="number" :min="feedPurchaseOwned ? undefined : 1" :max="feedPurchaseOwned ? undefined : 99" :step="feedPurchaseOwned ? 'any' : 1" :required="!feedPurchaseOwned">
                </label>
                <p v-if="draft.buyEnabled && feedPurchaseOwned" class="automation-notice" role="status">
                  {{ draft.growGrass ? '自种牧草' : '智能供草' }}已接管牧草，指定牧草购买暂停。
                </p>
              </fieldset>
            </div>
          </details>
          <details v-if="manualPlacement || manualPurchase || (draft.buyEnabled && feedPurchaseOwned)" class="automation-disclosure automation-budget-rules">
            <summary>
              <span>手动额度</span><span aria-hidden="true" class="automation-chevron i-carbon-chevron-down" />
            </summary>
            <div class="automation-disclosure-content">
              <p v-if="fixedPlacement && (!draft.ranchId || !draft.cubId || !draft.cubDailyLimit)" class="automation-note">
                指定放养需选幼崽、栏舍并填写每日上限。
              </p>
              <p v-if="fixedPurchase && (!draft.goodsId || !draft.currencyDailyLimit)" class="automation-note">
                指定购买需选商品并填写每日上限。
              </p>
              <p v-if="draft.buyEnabled && feedPurchaseOwned" class="automation-note">
                仍可为指定牧草购买保存额度，{{ draft.growGrass ? '自种牧草' : '智能供草' }}期间暂停使用。
              </p>
              <div class="automation-config-grid">
                <template v-if="manualPlacement">
                  <label class="automation-field"><span>每日最多放养</span><input v-model.number="draft.cubDailyLimit" type="number" :min="manualStockBudget ? 1 : 0" max="1000000000" required></label>
                  <label class="automation-field"><span>每种幼崽至少保留</span><input v-model.number="draft.cubReserve" type="number" min="0" max="1000000000" required></label>
                </template>
                <template v-if="manualPurchase || (draft.buyEnabled && feedPurchaseOwned)">
                  <label class="automation-field"><span>允许消耗的货币</span><select v-model="draft.currencyId"><option v-if="!state?.currencies?.length" :value="draft.currencyId">请刷新余额</option><option v-for="coin in state?.currencies || []" :key="coin.id" :value="coin.id" :disabled="fixedPurchase && !!selectedGood && coin.id !== selectedGood.price.id">{{ coin.name }} · 可用 {{ coin.available }}</option></select></label>
                  <label class="automation-field"><span>每日最多花费</span><input v-model.number="draft.currencyDailyLimit" type="number" :min="manualStockBudget && draft.buyMissingCubs ? 1 : 0" max="1000000000" :required="manualPurchase"></label>
                  <label class="automation-field"><span>至少保留货币</span><input v-model.number="draft.currencyReserve" type="number" min="0" max="1000000000" :required="manualPurchase"></label>
                </template>
              </div>
              <p class="automation-note">
                {{ manualStockBudget ? '窝、棚和指定操作共用额度。幼崽商店使用金券。' : '' }}每日额度按北京时间零点重置，待核对结果仍暂停。
              </p>
            </div>
          </details>
        </div>
      </div>

      <div :hidden="section !== 'cans'" class="auto-stack" data-auto-pane="cans">
        <section class="automation-card" aria-label="罐头加速">
          <label class="automation-control automation-card-toggle">
            <input v-model="draft.canEnabled" name="canEnabled" class="automation-switch" type="checkbox" role="switch">
            <span>自动用罐头加速</span>
          </label>
          <p class="automation-note">
            只为指定栏舍和阶段的动物加速，每轮最多操作一次。
          </p>
          <p v-if="state?.canPending ?? automation.canPending" class="automation-notice" role="status">
            等待核对上次罐头操作，暂不重复使用。其他任务照常进行。
          </p>
          <template v-if="draft.canEnabled">
            <div class="can-room-list" role="group" aria-label="加速栏舍与阶段">
              <div class="can-room-row">
                <label class="automation-field"><span>加速栏舍</span>
                  <select v-model="draft.canRanchId" name="canRanchId" required>
                    <option value="" :disabled="!!extraCanRooms.length">选择已建的窝或棚</option>
                    <option v-if="draft.canRanchId && !savedCanRoom" :value="draft.canRanchId">已保存的栏舍（当前不可用）</option>
                    <option v-for="(room, index) in canRooms" :key="room.id" :value="room.id" :disabled="chosenRoom(room.id)">{{ index + 1 }} · {{ room.name }} Lv.{{ room.level }}</option>
                  </select>
                </label>
                <label class="automation-field"><span>加速阶段</span>
                  <select v-model.number="draft.canStage" name="canStage" required>
                    <option value="" :disabled="!!extraCanRooms.length">选择阶段</option>
                    <option v-for="(stage, i) in canStages" :key="stage" :value="i + 1">{{ stage }}</option>
                  </select>
                </label>
                <button v-if="extraCanRooms.length" type="button" class="can-remove" aria-label="移除第 1 个加速栏舍" @click="removeFirstCanRoom">
                  <span class="i-carbon-trash-can" aria-hidden="true" />
                </button>
              </div>
              <div v-for="(rule, i) in extraCanRooms" :key="i" class="can-room-row">
                <label class="automation-field"><span>附加栏舍 {{ i + 1 }}</span>
                  <select v-model="rule.ranchId" :name="`canAdditionalRanch${i}`" required>
                    <option v-if="!hasCanRoom(rule.ranchId)" :value="rule.ranchId">已保存的栏舍（当前不可用）</option>
                    <option v-for="(room, index) in canRooms" :key="room.id" :value="room.id" :disabled="chosenRoom(room.id, i)">{{ index + 1 }} · {{ room.name }} Lv.{{ room.level }}</option>
                  </select>
                </label>
                <label class="automation-field"><span>加速阶段</span>
                  <select v-model.number="rule.stage" :name="`canAdditionalStage${i}`" required>
                    <option v-for="(stage, j) in canStages" :key="stage" :value="j + 1">{{ stage }}</option>
                  </select>
                </label>
                <button type="button" class="can-remove" :aria-label="`移除第 ${i + 2} 个加速栏舍`" @click="draft.canAdditional.splice(i, 1)">
                  <span class="i-carbon-trash-can" aria-hidden="true" />
                </button>
              </div>
              <div v-if="draft.canRanchId && draft.canStage && freeCanRooms.length && extraCanRooms.length < 15" class="can-room-actions">
                <BaseButton type="button" variant="secondary" @click="addCanRoom()">
                  <span class="i-carbon-add mr-1" aria-hidden="true" />添加栏舍
                </BaseButton>
                <BaseButton v-if="freeCanRooms.length > 1" type="button" variant="text" @click="addCanRoom(true)">
                  添加全部已建栏舍
                </BaseButton>
              </div>
              <p v-if="extraCanRooms.length" class="automation-note">
                已选 {{ extraCanRooms.length + 1 }} 个栏舍，按各自阶段轮流加速，共用每日加速和补罐上限。跳过空栏和当前不可用的栏舍。
              </p>
            </div>
            <div class="automation-config-grid">
              <label class="automation-field"><span>每日加速上限（分钟）</span>
                <input v-model.number="draft.canDailyMinutes" name="canDailyMinutes" type="number" min="1" max="1000000000" required>
              </label>
            </div>
            <fieldset class="automation-routine">
              <legend>允许使用的罐头</legend>
              <div class="automation-routine-grid">
                <label v-for="bucket in canBuckets" :key="bucket.id" class="automation-control">
                  <input v-model="draft.canBucketIds" name="canBucketIds" type="checkbox" :value="bucket.id" :required="!chosenCanBuckets.length">
                  <span>{{ bucket.name }}</span>
                </label>
              </div>
            </fieldset>
            <div class="automation-config-grid">
              <label v-for="bucket in chosenCanBuckets" :key="bucket.id" class="automation-field">
                <span>{{ bucket.name }}桶内保留（分钟）</span>
                <input v-model.number="draft[bucket.minutes]" :name="bucket.minutes" type="number" min="0" max="1000000000" required>
              </label>
            </div>
            <p v-if="draft.canBucketIds.includes('7003')" class="automation-note">
              已用过普通罐头的动物仅可使用有机罐头，需勾选有机罐头才会使用。
            </p>
            <label class="automation-control">
              <input v-model="draft.canRefill" name="canRefill" type="checkbox"><span>时长不足时用库存补罐</span>
            </label>
            <div v-if="draft.canRefill" class="automation-config-grid">
              <label class="automation-field"><span>每日补罐上限（件）</span>
                <input v-model.number="draft.canRefillDailyLimit" name="canRefillDailyLimit" type="number" min="1" max="1000000000" required>
              </label>
              <label v-for="bucket in chosenCanBuckets" :key="bucket.id" class="automation-field">
                <span>{{ bucket.name }}库存保留（件）</span>
                <input v-model.number="draft[bucket.items]" :name="bucket.items" type="number" min="0" max="1000000000" required>
              </label>
            </div>
            <p v-if="draft.canRefill" class="automation-note">
              只用能补足本次缺口的最小一件库存，不购买。补罐后下一轮重新检查动物。
            </p>
            <p class="automation-note">
              {{ canUsage }}。两种罐头共用每日上限，结果未知时保留额度。
            </p>
            <p v-if="!draft.enabled" class="automation-notice">
              保存后需启用牧场自动化才会加速。
            </p>
          </template>
        </section>
      </div>

      <section :hidden="section !== 'friends'" class="auto-block space-y-3" data-auto-pane="friends">
        <h4 class="auto-title">
          <span class="auto-icon"><span class="i-carbon-user-multiple" aria-hidden="true" /></span>
          好友牧场
        </h4>
        <div class="auto-list">
          <label v-for="action in friendActions" :key="action.key" class="automation-control action-row">
            <input v-model="draft[action.key]" type="checkbox" role="switch" class="automation-switch"><span>{{ action.name }}</span>
          </label>
        </div>
        <section v-if="draft.friendMosquito" class="space-y-2">
          <div class="automation-routine-grid">
            <label class="automation-field">
              <span>好友 GID</span>
              <input v-model.trim="draft.mosquitoTarget" inputmode="numeric" required pattern="[1-9][0-9]{0,18}" maxlength="19" placeholder="填写一位好友的 GID">
            </label>
            <label v-if="!followMosquitoQuota" class="automation-field">
              <span>每日上限（次）</span>
              <input v-model.number="draft.mosquitoDailyLimit" type="number" min="1" step="1" required>
            </label>
          </div>
          <div class="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-teal-500/8 px-3 py-2.5 text-sm">
            <label class="inline-flex min-h-9 cursor-pointer items-center gap-2 font-medium">
              <input v-model="followMosquitoQuota" type="checkbox" class="h-4 w-4 accent-teal-600">
              按游戏剩余次数
            </label>
            <span class="text-xs tabular-nums text-teal-800 dark:text-teal-200">今日已用 {{ automation.usage?.mosquito || 0 }} 次</span>
          </div>
          <p class="automation-note">
            {{ followMosquitoQuota ? '自动跟随游戏总额度。' : '达到自定上限或游戏额度就停止。' }}每次帮助时放一只，单个栏舍已有 3 只会跳过。遵守黑名单和静默时段，换好友不重置用量。
          </p>
          <p v-if="automation.mosquitoRemaining != null" class="automation-note tabular-nums">上次放置后，游戏剩余 {{ automation.mosquitoRemaining }} 次</p>
          <p v-if="automation.mosquitoPending" class="automation-note" role="status">
            上次放蚊子结果未确认，已暂停捣乱。再次访问原好友牧场时会核对新增的蚊子。
          </p>
        </section>
        <p v-if="draft.sellProducts" class="automation-note">
          收获后按每批当前报价出售普通、巨大化产物和闪耀动物的货架产物。保留闪耀成体、可放养幼崽、锁定库存和任务需要的鸡蛋。
        </p>
        <p v-if="draft.friendSteal || draft.friendClean" class="automation-note">
          好友清理与农场共用「帮助」时段。农场帮助经验满后，牧场仍会清理，所得牧场经验按本次清理回执记录。「偷产物」根据好友动物的生产时间和货架采摘延迟独立安排。成熟时间不可见时，牧场会择时分批探访。两项都遵守好友黑名单和静默时段。
        </p>
        <details v-if="draft.friendSteal" class="automation-note">
          <summary>好友产物复查时间（{{ automation.friendMaturities?.length || 0 }}）</summary>
          <div v-for="row in automation.friendMaturities" :key="row.gid">
            {{ row.name }} · {{ new Date(row.at).toLocaleString() }}
          </div>
          <p v-if="!automation.friendMaturities?.length">
            尚未观察到可定时复查的产物。
          </p>
          <BaseButton type="button" size="sm" variant="text" :disabled="saving" @click="emit('retryPolicy')">
            刷新复查时间
          </BaseButton>
        </details>
      </section>

      <div :hidden="section !== 'shine'" class="auto-stack" data-auto-pane="shine">
        <section v-if="draft.shineResearch !== undefined" data-shine-settings tabindex="-1" class="automation-card scroll-mt-24 focus-visible:outline-teal-600" aria-label="闪耀托管">
          <div class="automation-card-heading automation-market-heading">
            <strong class="inline-flex items-center gap-2"><span class="i-fas-star text-amber-500" /> 闪耀托管</strong>
            <BaseButton type="button" variant="secondary" @click="suggestShine">
              使用不花点券的推荐设置
            </BaseButton>
          </div>
          <p class="automation-note">
            推荐设置会开启牧场托管、生产与收获、培育、放养和装扮。默认先集齐四种，保留已指定的品种。达到 26 级且地图允许时，自动启用培育所。保存后生效。
          </p>
          <div class="shine-switches">
            <label class="automation-control action-row"><input v-model="draft.shineResearch" class="automation-switch" type="checkbox" role="switch"> 自动培育</label>
            <label class="automation-control action-row"><input v-model="draft.shineRaise" class="automation-switch" type="checkbox" role="switch"> 优先放养闪耀幼崽</label>
            <label class="automation-control action-row"><input v-model="draft.shineDisplay" class="automation-switch" type="checkbox" role="switch"> 自动放置装扮</label>
          </div>
          <div v-if="draft.shineResearch" class="grid mt-4 gap-3 sm:grid-cols-2">
            <label class="grid gap-1 text-sm">培育目标
              <select
                aria-label="闪耀培育目标"
                :aria-describedby="draft.shineCollectSet || !draft.shineAnimal ? shineGoalNoteId : undefined"
                :value="draft.shineCollectSet ? 'collect' : draft.shineAnimal"
                @change="changeShineGoal"
              >
                <option value="collect">收集四种 · 集齐即停</option>
                <option value="">持续培育</option>
                <option value="60002">鸭 · 1080 金券</option>
                <option value="60003">鹅 · 2712 金券</option>
                <option value="60004">兔子 · 4068 金券</option>
                <option value="60005">火鸡 · 5640 金券</option>
              </select>
            </label>
            <p v-if="draft.shineCollectSet" :id="shineGoalNoteId" class="automation-note sm:col-span-2">
              幼崽、在养动物和装扮都算已拥有。只培育缺少的品种，先选金券消耗少的。余额或额度不足时保留材料。
            </p>
            <p v-else-if="!draft.shineAnimal" :id="shineGoalNoteId" class="automation-note sm:col-span-2">
              优先补齐没有幼崽、也没有在养动物的品种。同等条件下先选金券花费少的。集齐后仍会在预算内继续培育。
            </p>
            <label v-for="[key, name] in shineLimits" :key="key" class="grid gap-1 text-sm">{{ name }}
              <input v-model.number="draft[key]" type="number" min="0" max="1000000000" step="1" required>
            </label>
            <p class="automation-note sm:col-span-2">
              每次先用 1000 松果和对应的金券。松果次数用完后，只有额外点券上限大于零时才使用点券，绝不补买或用钻石抵扣。
            </p>
          </div>
          <label v-if="draft.shineDisplay" class="grid mt-4 gap-1 text-sm">装扮目标
            <select v-model.number="draft.shineColor">
              <option v-for="(effect, i) in ['最高评分', '金券收益', '牧场经验', '生长提速', '产物数量', '变异概率']" :key="i" :value="i">{{ effect }}</option>
            </select>
            <span class="automation-note">只填空位，不会替换正在使用的装扮。</span>
          </label>
        </section>
      </div>

      <div :hidden="section !== 'market'" class="auto-stack" data-auto-pane="market">
        <section class="automation-card" aria-label="牧场集市">
          <div class="automation-card-heading automation-market-heading">
            <label class="automation-control automation-card-toggle">
              <input
                v-model="draft.marketEnabled" class="automation-switch" type="checkbox" role="switch"
                @change="previewMarket(($event.target as HTMLInputElement).checked)"
              >
              <span>集市自动兑换</span>
            </label>
            <BaseButton type="button" variant="secondary" :loading="loading" @click="emit('load', '7', true)">
              查看本轮货架
            </BaseButton>
          </div>
          <p class="automation-note">
            神秘商店开放时，每次只处理一单，按实时售价、剩余限购和可用余额缩量。
          </p>
          <div v-if="market" class="automation-note" role="status">
            <p v-if="market.status !== 'open'">
              集市未开放或已换轮，请在开放时间重新查看。
            </p>
            <p v-else-if="!market.goods.length">
              本轮没有可核实的商品。
            </p>
            <div v-if="marketFunds.length" class="market-funds">
              <div v-for="fund in marketFunds" :key="fund.id">
                <strong>{{ fund.name }}可用 {{ fund.wallet.available }}</strong>
                <span>{{ fund.allowance ? `今日余量 ${fund.budget > 0n ? fund.budget : 0}` : '未开通' }}</span>
                <span v-if="Number(fund.wallet.locked)">锁定 {{ fund.wallet.locked }}</span>
                <span v-if="Number(fund.wallet.expired)">已过期或临期 {{ fund.wallet.expired }}</span>
                <span v-if="fund.retained">保留 {{ fund.retained }}</span>
              </div>
            </div>
            <ul v-if="marketRows.length" class="market-shelf" aria-label="本轮商品与单项可兑换数">
              <li v-for="{ card, label, active } in marketRows" :key="card.id">
                <div>
                  <strong>{{ marketRewardName(card.reward) }} × {{ card.reward.count }}</strong>
                  <span>{{ card.shelf }} · {{ card.price.count }} {{ card.price.name }}
                    {{ card.terms.price !== card.terms.base ? `（原价 ${card.terms.base}）` : '' }}
                    {{ card.terms.remaining != null ? ` · 剩余 ${card.terms.remaining} 份` : '' }}</span>
                </div>
                <span class="market-result" :class="{ 'is-ready': active }">{{ label }}</span>
              </li>
            </ul>
            <p v-if="marketRows.length" class="market-caption">
              按当前设置分别估算，不能相加。保存后按实时余额和价格逐单核对。
            </p>
          </div>
          <template v-if="draft.marketEnabled">
            <label class="automation-control">
              <input v-model="draft.marketAllGoods" name="marketAllGoods" type="checkbox">
              <span>每轮兑换全部商品</span>
            </label>
            <p class="automation-note">
              {{ draft.marketAllGoods ? '同一奖励出现在多个货架时，会按商品分别兑换，每轮各一单。' : '按所选物品兑换，同一奖励每轮最多一单。' }}
            </p>
            <div v-if="draft.marketAllGoods" class="automation-note">
              <BaseButton type="button" variant="outline" @click="includeFullPrice">
                含原价，每件最多 99 份
              </BaseButton>
              <p>此按钮只填入 10 折和 99 份。保存后按货架顺序逐笔兑换，受剩余限购、当日额度和余额保留量约束。不限购商品也最多兑换 99 份。</p>
            </div>
            <p v-if="!marketConfigured" class="automation-note">
              {{ draft.marketAllGoods ? '请为至少一种货币设置大于 0 的每日上限。' : '请勾选物品，并为对应币种设置大于 0 的每日上限。' }}
            </p>
            <p v-if="!draft.enabled" class="automation-note">
              保存后需启用牧场自动化才会兑换。
            </p>
            <div v-if="!draft.marketAllGoods" class="automation-grid">
              <label v-for="item in marketChoices" :key="item.id" class="automation-control">
                <input v-model="draft.marketItemIds" type="checkbox" :value="item.id">
                <span>{{ item.name }}</span>
              </label>
            </div>
            <div class="automation-config-grid">
              <label class="automation-field"><span>最高折扣（折）</span>
                <input v-model.number="marketRate" type="number" min="0.1" max="10" step="0.1" required>
              </label>
              <label class="automation-field"><span>{{ draft.marketAllGoods ? '每件商品每轮最多（份）' : '每种每轮最多（份）' }}</span>
                <input v-model.number="draft.marketPerItem" type="number" min="1" max="99" required>
              </label>
              <template v-for="item in marketLimits" :key="item.id">
                <label class="automation-field">
                  <span>{{ item.name }}每日上限</span>
                  <input v-model.number="draft[item.key]" :name="item.key" type="number" min="0" max="1000000000" required>
                  <small v-if="automation.usage?.[`exchange:${item.id}`]">今日已占用 {{ automation.usage[`exchange:${item.id}`] }}</small>
                </label>
                <label v-if="draft.marketAllGoods" class="automation-field">
                  <span>{{ item.name }}余额至少保留</span>
                  <input v-model.number="draft[item.reserve]" :name="item.reserve" type="number" min="0" max="1000000000" required>
                </label>
              </template>
            </div>
            <p class="automation-note">
              填 8 表示八折及以下，10 包含原价。各币种仅按实际货架使用，上限为 0 时禁用。结果不明会占用当日额度。
            </p>
            <p v-if="draft.marketAllGoods" class="automation-note">
              余额保留量填 0 时，可在当日额度内用完该币种的可用余额。
            </p>
          </template>
        </section>

        <section class="automation-card" aria-label="设施自动升级">
          <label class="automation-control automation-card-toggle">
            <input v-model="draft.upgradeEnabled" class="automation-switch" type="checkbox" role="switch">
            <span>设施自动升级</span>
          </label>
          <div v-if="draft.upgradeEnabled" class="automation-config-grid">
            <label class="automation-field"><span>已建设施</span>
              <select v-model="draft.upgradeFacilityId" required @change="draft.upgradeTargetLevel = 0">
                <option value="">选择窝、棚或牧草机</option>
                <option v-if="draft.upgradeFacilityId && !upgradeFacility" :value="draft.upgradeFacilityId">已保存的设施（当前不可用）</option>
                <option v-for="facility in upgradeFacilities" :key="facility.id" :value="facility.id" :disabled="chosenUpgrade(facility.id) || (facility.level >= facility.maxLevel && facility.id !== draft.upgradeFacilityId)">
                  {{ facility.name }} Lv.{{ facility.level }} · #{{ facility.id }}
                </option>
              </select>
            </label>
            <label class="automation-field"><span>目标等级</span>
              <select v-model.number="draft.upgradeTargetLevel" required>
                <option value="">选择目标等级</option>
                <option v-if="!upgradeFacility && draft.upgradeTargetLevel" :value="draft.upgradeTargetLevel">Lv.{{ draft.upgradeTargetLevel }}</option>
                <option v-for="level in upgradeLevels" :key="level" :value="level">Lv.{{ level }}</option>
              </select>
            </label>
            <template v-for="(row, index) in extraFacilities" :key="index">
              <label class="automation-field"><span>附加设施 {{ index + 1 }}</span>
                <select v-model="row.facilityId" required @change="row.targetLevel = 0">
                  <option value="">选择窝、棚或牧草机</option>
                  <option v-if="row.facilityId && !upgradeById(row.facilityId)" :value="row.facilityId">已保存的设施（当前不可用）</option>
                  <option v-for="item in upgradeFacilities" :key="item.id" :value="item.id" :disabled="chosenUpgrade(item.id, index) || (item.level >= item.maxLevel && item.id !== row.facilityId)">
                    {{ item.name }} Lv.{{ item.level }} · #{{ item.id }}
                  </option>
                </select>
              </label>
              <label class="automation-field"><span>目标等级</span>
                <select v-model.number="row.targetLevel" required>
                  <option value="">选择目标等级</option>
                  <option v-if="row.targetLevel && !upgradeById(row.facilityId)" :value="row.targetLevel">Lv.{{ row.targetLevel }}</option>
                  <option v-for="level in availableLevels(upgradeById(row.facilityId), row.targetLevel)" :key="level" :value="level">Lv.{{ level }}</option>
                </select>
              </label>
              <BaseButton type="button" variant="secondary" @click="draft.upgradeAdditional.splice(index, 1)">
                移除附加设施 {{ index + 1 }}
              </BaseButton>
            </template>
            <BaseButton v-if="moreUpgrades && draft.upgradeFacilityId" type="button" variant="secondary" @click="draft.upgradeAdditional.push({ facilityId: '', targetLevel: 0 })">
              添加升级设施
            </BaseButton>
            <label class="automation-field"><span>每日升级金券上限</span>
              <input v-model.number="draft.upgradeDailyLimit" type="number" min="1" max="1000000000" required>
            </label>
            <label class="automation-field"><span>金券保留量</span>
              <input v-model.number="draft.upgradeReserve" type="number" min="0" max="1000000000" required>
            </label>
          </div>
          <p v-if="draft.upgradeEnabled" class="automation-note">
            各设施共用升级额度，按实时金券报价轮流逐级升级。优先完成到期升级，达到各自目标即停。升级额度与补栏额度分开计算。
          </p>
          <p v-if="upgradePending" class="automation-notice" role="status">
            有设施升级回执待核对，程序会等待原设施的阶段变化。
          </p>
        </section>
      </div>

      <p v-if="policyError" role="alert" class="automation-notice">
        {{ policyError }}
      </p>
      <p v-if="optionsError" role="alert" class="automation-notice">
        {{ optionsError }}
      </p>
      <footer class="automation-footer auto-savebar">
        <span v-if="dirty" class="auto-pending" role="status">未保存</span>
        <span v-else class="auto-muted">{{ automation.policy.enabled ? '托管已启用' : '托管已关闭' }}</span>
        <BaseButton
          type="button" variant="secondary" title="刷新库存和商店" aria-label="刷新库存和商店"
          :loading="loading" @click="emit('load', String(draft.shopId), true)"
        >
          <span aria-hidden="true" class="i-carbon-renew" /><span class="refresh-caption">刷新库存和商店</span>
        </BaseButton>
        <BaseButton type="submit" variant="primary" :loading="saving">
          保存牧场自动化
        </BaseButton>
      </footer>
    </form>

    <div v-else-if="policyError && !saving" class="automation-unavailable">
      <p role="alert">
        {{ policyError }}
      </p>
      <BaseButton type="button" variant="secondary" @click="emit('retryPolicy')">
        重新读取自动化设置
      </BaseButton>
    </div>
    <p v-else role="status" class="automation-unavailable">
      正在读取该账号的自动化设置。
    </p>
  </details>
</template>

<style scoped>
.can-room-list {
  display: grid;
  min-width: 0;
  gap: 0.75rem;
  container-type: inline-size;
}

.can-room-row {
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(5.75rem, 1fr) auto;
  gap: 0.5rem;
  align-items: end;
}

.can-room-row:has(> :last-child:nth-child(2)) {
  grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr);
}

@container (max-width: 260px) {
  .can-room-list .can-room-row {
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
  }

  .can-room-row > label {
    grid-column: 1;
  }

  .can-room-row > .can-remove {
    grid-area: 1 / 2 / 3 / 3;
  }

  .can-room-row + .can-room-row {
    padding-top: 0.75rem;
    border-top: 1px solid var(--automation-stroke);
  }
}

.can-room-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}

.can-remove {
  display: inline-flex;
  width: 2.75rem;
  height: 2.75rem;
  align-items: center;
  justify-content: center;
  border-radius: 0.75rem;
  color: var(--text-secondary, currentColor);
  background: var(--surface-2);
}

.can-remove:hover,
.can-remove:focus-visible {
  color: #b42318;
  background: #fef3f2;
}

.ranch-automation {
  --automation-stroke: var(--surface-border-strong, #aebaca);
  --automation-muted: var(--auto-muted);
  --automation-accent: var(--theme-primary, #1d4ed8);
  margin-block: 1rem;
  border: 1px solid var(--surface-border, #d5deeb);
  border-radius: 16px;
  background: var(--surface-1);
  color: var(--theme-text, #172235);
  container-type: inline-size;
}
.ranch-automation summary {
  list-style: none;
  cursor: pointer;
}
.ranch-automation summary::-webkit-details-marker {
  display: none;
}
.automation-heading,
.automation-card-heading,
.automation-master,
.automation-footer {
  display: flex;
  align-items: center;
  gap: 12px;
}
.automation-heading {
  min-height: 64px;
  padding: 10px 16px;
  border-radius: 15px;
}
.automation-heading:hover,
.automation-disclosure summary:hover,
.automation-control:hover {
  background: color-mix(in srgb, var(--automation-accent) 7%, transparent);
}
.automation-title {
  margin-inline-end: auto;
  font-weight: 700;
}
.automation-icon {
  display: inline-grid;
  flex: none;
  place-items: center;
  width: 36px;
  height: 36px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--automation-accent) 13%, var(--surface-1, #fff));
  color: color-mix(in srgb, var(--theme-text, #172235) 65%, var(--automation-accent));
  font-size: 20px;
}
.automation-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  border: 1px solid var(--surface-border, #d5deeb);
  border-radius: 999px;
  background: var(--surface-1, #fff);
  color: var(--automation-muted);
  font-size: 12px;
  font-weight: 650;
  white-space: nowrap;
}
.automation-status::before {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
  content: '';
}
.automation-status.is-on {
  color: #166044;
  background: #e9f8f0;
  border-color: #b8dfca;
}
.dark .automation-status.is-on {
  color: #baf4d5;
  background: #173b31;
  border-color: #376958;
}
.automation-chevron {
  flex: none;
  color: var(--automation-muted);
  font-size: 16px;
}
details[open] > summary .automation-chevron {
  transform: rotate(180deg);
}
.automation-form {
  display: grid;
  gap: var(--auto-space);
  padding: 0 16px;
  grid-template-columns: minmax(0, 1fr);
  font-size: 14px;
}
.automation-master {
  justify-content: flex-start;
  flex-wrap: wrap;
  padding: 4px 12px;
  border: 1px solid var(--surface-border, #d5deeb);
  border-radius: 12px;
  background: var(--surface-1, #fff);
}
.automation-master > .automation-control {
  flex-direction: row-reverse;
  flex: 0 1 auto;
  justify-content: space-between;
  max-width: 100%;
  padding-inline: 0;
  font-weight: 600;
}
.automation-master > .automation-note {
  flex: 1 1 19rem;
  padding-block: 0.35rem;
}
.automation-cards {
  align-items: start;
}
.automation-control.action-row {
  flex-direction: row-reverse;
  justify-content: space-between;
  padding-inline: 0;
  border-radius: 0;
}
.automation-control {
  display: flex;
  min-height: 44px;
  align-items: center;
  gap: 9px;
}
.automation-note {
  color: var(--automation-muted);
}
.automation-cards,
.automation-config-grid,
.automation-grid,
.automation-routine-grid {
  display: grid;
  gap: 10px;
}
.automation-cards,
.automation-config-grid,
.automation-grid {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
.automation-routine-grid {
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 6px;
}
.automation-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  padding: 12px;
  border: 1px solid var(--surface-border, #d5deeb);
  border-radius: 12px;
  background: var(--surface-1, #fff);
}
.automation-stock-card {
  --card-accent: var(--automation-accent);
}
.automation-feed-card {
  --card-accent: var(--automation-accent);
}
.automation-card .automation-icon {
  background: color-mix(in srgb, var(--card-accent) 14%, var(--surface-1, #fff));
  color: color-mix(in srgb, var(--theme-text, #172235) 68%, var(--card-accent));
}
.automation-card-toggle {
  flex: 1;
  flex-direction: row-reverse;
  justify-content: space-between;
  font-size: 15px;
  font-weight: 700;
}
.automation-card-toggle > span {
  text-wrap: balance;
}
.market-funds,
.market-shelf {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr));
  gap: 8px;
  margin: 8px 0;
  padding: 0;
  list-style: none;
}
.market-funds {
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 138px), 1fr));
}
.market-shelf li,
.market-funds > div {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 5px 10px;
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, currentColor 16%, transparent);
  border-radius: 12px;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
  line-height: 1.55;
}
.market-funds > div {
  flex-direction: column;
  align-items: flex-start;
  gap: 0;
  border-color: transparent;
  background: color-mix(in srgb, var(--automation-accent) 7%, transparent);
}
.market-shelf li > div { min-width: 0; }
.market-shelf strong,
.market-funds strong { display: block; color: var(--text-primary, inherit); }
.market-result {
  padding: 3px 8px;
  border-radius: 8px;
  background: color-mix(in srgb, currentColor 7%, transparent);
}
.market-result.is-ready { color: #10603f; background: #e0f7ed; font-weight: 650; }
.dark .market-result.is-ready { color: #abf4ce; background: #174237; }
.market-caption { margin: 6px 0 0; }
.automation-market-heading {
  flex-wrap: wrap;
  row-gap: 4px;
}
.automation-market-heading .automation-card-toggle {
  flex: 2 1 max-content;
}
.automation-market-heading > button {
  flex: 0 1 auto;
}
.shine-switches {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 15rem), 1fr));
  column-gap: 2rem;
  border-block: 1px solid var(--surface-border);
}
.automation-card-copy {
  flex: 1;
  color: var(--automation-muted);
  line-height: 1.55;
}
.automation-card-copy,
.automation-note,
.automation-notice {
  margin: 0;
  overflow-wrap: anywhere;
}
.automation-note,
.automation-notice {
  font-size: 13px;
  line-height: 1.55;
}
.automation-notice {
  padding: 7px 9px;
  border-inline-start: 2px solid var(--card-accent, var(--automation-accent));
  border-radius: 4px;
  background: color-mix(in srgb, var(--card-accent, var(--automation-accent)) 8%, var(--surface-1, #fff));
}
.automation-control {
  padding: 4px 8px;
  border-radius: 8px;
  cursor: pointer;
}
.automation-control:has(input:disabled) {
  color: var(--automation-muted);
  cursor: default;
}
.automation-control input {
  flex: none;
  width: 17px;
  height: 17px;
  margin: 0;
  accent-color: var(--automation-accent);
}
.automation-control .automation-switch {
  position: relative;
  appearance: none;
  width: 44px;
  height: 24px;
  border-radius: 99px;
  border: none;
  background: color-mix(in srgb, var(--theme-text) 29%, var(--surface-1));
  cursor: pointer;
}
.automation-switch::after {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: #fff;
  content: '';
}
.automation-switch:checked {
  background: var(--automation-accent);
}
.automation-switch:checked::after {
  left: 22px;
  background: var(--theme-on-primary);
}
.automation-routine,
.automation-rule {
  min-width: 0;
  margin: 0;
  padding: 6px 10px 8px;
  border: 1px solid var(--surface-border, #d5deeb);
  border-radius: 10px;
  background: var(--surface-1, #fff);
}
.automation-routine legend,
.automation-rule legend {
  padding-inline: 4px;
  font-weight: 650;
}
.automation-rule {
  display: grid;
  gap: 8px;
  align-content: start;
}
.automation-rule-list {
  border: 1px solid var(--surface-border, #d5deeb);
  border-radius: 11px;
  background: var(--surface-1, #fff);
}
.automation-rule-list > details + details {
  border-top: 1px solid var(--surface-border, #d5deeb);
}
.automation-disclosure summary {
  display: flex;
  min-height: 44px;
  align-items: center;
  justify-content: space-between;
  gap: 9px;
  padding: 5px 10px;
  border-radius: 8px;
  font-weight: 600;
}
.automation-card > .automation-disclosure {
  border-top: 1px solid var(--surface-border, #d5deeb);
}
.automation-disclosure-content {
  display: grid;
  gap: 9px;
  padding: 3px 10px 10px;
}
.automation-field {
  display: grid;
  min-width: 0;
  gap: 4px;
  align-content: start;
}
.automation-form input[type='number'],
.automation-form select {
  min-width: 0;
  min-height: 44px;
  max-width: 100%;
  padding: 6px 9px;
  border: 1px solid var(--automation-stroke);
  border-radius: 8px;
  color: inherit;
  background: var(--input-bg, #fff);
}
.automation-field input,
.automation-field select {
  width: 100%;
}
.dark .automation-form {
  color-scheme: dark;
}
.ranch-automation :is(summary, button, select, input):focus-visible {
  outline: 2px solid var(--automation-accent);
  outline-offset: 3px;
}
.automation-footer {
  justify-content: flex-start;
  flex-wrap: wrap;
  align-self: end;
}
.automation-footer > button:last-child {
  margin-left: 0;
}
.automation-footer > span {
  margin-right: auto;
  flex: none;
}
@container (max-width: 32rem) {
  .automation-footer .refresh-caption {
    display: none;
  }
  .automation-footer > button:first-of-type {
    min-width: 44px;
  }
  .automation-footer {
    gap: 0.45rem;
  }
  .automation-footer > button {
    padding-inline: 0.65rem;
  }
}
.automation-footer button,
.automation-unavailable button {
  gap: 7px;
  min-height: 44px;
}
.automation-unavailable {
  display: grid;
  justify-items: start;
  gap: 8px;
  padding: 0 16px 16px;
  color: var(--automation-muted);
}
@container (max-width: 660px) {
  .automation-routine-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@container (max-width: 520px) {
  .automation-heading {
    padding-inline: 10px;
  }
  .automation-form {
    padding-inline: 10px;
  }
  .automation-cards,
  .automation-config-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .automation-master {
    gap: 0;
  }
  .automation-master > .automation-control {
    flex: 1 1 100%;
  }
  .automation-master > .automation-note {
    padding-block: 0 0.5rem;
  }
}
@container (max-width: 300px) {
  .automation-routine-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
@container (max-width: 340px) {
  .automation-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .automation-footer > .auto-muted {
    display: none;
  }
  .automation-footer > .auto-pending {
    font-size: 0.75rem;
    padding-inline: 0.25rem;
  }
  .automation-footer {
    justify-content: flex-end;
  }
}
@media (forced-colors: active) {
  .automation-control .automation-switch {
    appearance: auto;
    width: 17px;
    height: 17px;
  }
  .automation-switch::after {
    display: none;
  }
}
</style>
