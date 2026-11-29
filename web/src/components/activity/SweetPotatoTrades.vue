<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import api from '@/api'
import BaseButton from '@/components/ui/BaseButton.vue'

interface ShopReference {
  activityId: number
  gid: number
  shareKey: string
}
interface Quote {
  shop: number
  name: string
  unitPrice: number
  remaining: number | null
  acceptsSales: boolean | null
  reference?: ShopReference
}
interface Goods {
  index: number
  unitPrice: number
  limit: number | null
  name: string
}
interface Stock {
  seeds: number
  potatoes: number
  coins: number
}
interface ComparisonBatch {
  quotes: Quote[]
  skipped: { shop: number, reason: 'not_friend' | 'not_buying' | 'expired' | 'unavailable' | 'roster_unavailable' }[]
  interrupted: boolean
  stock: Stock | null
  comparisonId?: string
  retryAfterMs?: number
}
interface Comparison {
  quotes: Quote[]
  skipped: ComparisonBatch['skipped']
  checked: number
  requested: number
  invalidLines: number[]
}
interface ComparisonQueue {
  references: ShopReference[]
  next: number
  rosterPending: ShopReference[]
  id?: string
}
interface Row {
  seller: string
  at: number | null
  count: number | null
  proceeds: number | null
  dividend: number | null
}
interface Plots {
  empty: number[]
  ready: number[]
}
type Action = 'seeds' | 'dividend' | 'sale' | 'exchange' | 'plantCrop' | 'harvestCrop' | 'share-shop'
type ConfirmedAction = Exclude<Action, 'seeds' | 'dividend'>
type Section = 'grow' | 'market' | 'rewards' | 'automation'

const props = defineProps<{
  accountId: string
  section: Section
  suspended: boolean
  seedsClaimed: boolean | null
  pendingDividend: number | null
}>()
const emit = defineEmits<{ changed: [] }>()
const route = '/api/activity/sweet-potato/trade'
const sweetPotatoActivityId = 2026111708
const friendShopBatchSize = 8
const busy = ref(false)
const working = ref('')
const feedbackSection = ref<Section>(props.section)
const controlsDisabled = computed(() => busy.value || props.suspended)
const fieldClass = 'min-h-11 min-w-0 max-w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900'
const cardClass = 'min-w-0 rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-800'
const infoClass = 'break-words rounded-lg bg-gray-50 px-3 py-2.5 text-sm text-gray-700 dark:bg-gray-900/60 dark:text-gray-200'
const message = ref('')
const error = ref('')
const market = ref<Quote | null>(null)
const stock = ref<Stock | null>(null)
const goods = ref<Goods[] | null>(null)
const records = ref<Row[] | null>(null)
const friendCodes = ref('')
const comparison = ref<Comparison | null>(null)
const comparisonWaiting = ref(false)
let queuedComparison: ComparisonQueue | null = null
let comparisonStop: AbortController | null = null
const shareCode = ref('')
const shareCodeInput = ref<HTMLInputElement | null>(null)
const skippedReasons = {
  not_friend: '不在当前账号的好友列表',
  not_buying: '当前没有可确认的收购额度',
  expired: '分享码已失效，请向好友重新获取',
  unavailable: '行情暂不可用',
  roster_unavailable: '好友名单本次读取不完整，暂无法核对',
}
const sellCount = ref(1)
const exchangeCount = ref(1)
const exchangeIndex = ref<number | null>(null)
const confirm = ref<ConfirmedAction | null>(null)
const plots = ref<Plots | null>(null)
const landId = ref<number | null>(null)
const plotAction = computed(() => {
  if (!landId.value || !plots.value)
    return null
  if (plots.value.empty.includes(landId.value))
    return 'plantCrop' as const
  return plots.value.ready.includes(landId.value) ? 'harvestCrop' as const : null
})
const selectedGoods = computed(() => goods.value?.find(row => row.index === exchangeIndex.value))
const maxSale = computed(() => market.value?.acceptsSales === true
  ? Math.min(stock.value?.potatoes ?? 0, market.value.remaining ?? 0)
  : 0)
const maxExchange = computed(() => selectedGoods.value?.name
  ? Math.min(selectedGoods.value.limit ?? 0, Math.floor((stock.value?.coins ?? 0) / selectedGoods.value.unitPrice))
  : 0)
const confirmation = ref<HTMLElement | null>(null)
let previewTrigger: HTMLElement | null = null
let generation = 0

function preview(action: ConfirmedAction | null, event: MouseEvent) {
  if (controlsDisabled.value || !action)
    return
  previewTrigger = event.currentTarget as HTMLElement
  confirm.value = action
  nextTick(() => confirmation.value?.focus())
}

function cancelPreview() {
  const trigger = previewTrigger
  confirm.value = null
  nextTick(() => trigger?.focus())
}

watch(() => props.accountId, () => {
  generation++
  comparisonStop?.abort()
  comparisonWaiting.value = false
  queuedComparison = null
  busy.value = false
  market.value = null
  stock.value = null
  goods.value = null
  records.value = null
  plots.value = null
  landId.value = null
  exchangeIndex.value = null
  friendCodes.value = ''
  comparison.value = null
  shareCode.value = ''
  sellCount.value = 1
  exchangeCount.value = 1
  working.value = ''
  confirm.value = null
  message.value = ''
  error.value = ''
}, { flush: 'sync' })
onBeforeUnmount(() => {
  generation++
  comparisonStop?.abort()
})
watch(confirm, (value) => { if (!value) previewTrigger = null }, { flush: 'sync' })
watch([() => props.section, () => props.suspended], ([section, suspended]) => {
  confirm.value = null
  if (section !== 'market' || suspended)
    comparisonStop?.abort()
})
watch(friendCodes, () => {
  comparisonStop?.abort()
  queuedComparison = null
  comparison.value = null
  if (market.value?.reference)
    market.value = null
  confirm.value = null
})
watch([market, sellCount, exchangeCount, exchangeIndex, landId], () => { confirm.value = null })

async function request<T>(action: string, accountId: string, body?: Record<string, unknown>) {
  const requestGeneration = generation
  const config = {
    headers: { 'x-account-id': accountId },
    timeout: 95_000, // The worker allows up to 90 seconds after resolving its connection scope.
    errorFeedback: 'consumer' as const,
    transformRequest: [(data: unknown, headers: Record<string, string>) => {
      if (requestGeneration !== generation || props.accountId !== accountId || props.suspended)
        throw Object.assign(new Error('账号或活动状态已变化'), { code: 'ERR_CANCELED' })
      // Bind the confirmed account after the shared Axios interceptor runs.
      headers['x-account-id'] = accountId
      if (data === undefined)
        return data
      headers['Content-Type'] = 'application/json'
      return JSON.stringify(data)
    }],
  }
  const response = body === undefined
    ? await api.get(`${route}/${action}`, config)
    : await api.post(`${route}/${action}`, body, config)
  const data = response.data
  if (data?.ok !== true || String(data.accountId) !== accountId)
    throw new Error(data?.error || '账号已切换，请重新读取活动')
  return data.result as T
}

async function run(key: string, action: (account: string, current: () => boolean) => Promise<void>) {
  if (controlsDisabled.value || !props.accountId)
    return
  const account = props.accountId
  const currentGeneration = generation
  const current = () => account === props.accountId && currentGeneration === generation
  error.value = ''
  message.value = ''
  feedbackSection.value = props.section
  working.value = key
  busy.value = true
  try {
    await action(account, current)
  }
  catch (e: any) {
    if (current())
      error.value = e?.response?.data?.error || e?.message || '活动操作未完成，请核对状态'
  }
  finally {
    if (current()) {
      working.value = ''
      busy.value = false
    }
  }
}

function loadQuote() {
  market.value = null
  confirm.value = null
  return run('quote', async (account, current) => {
    const data = await request<{ quote: Quote, stock: Stock }>('quote', account)
    if (current()) {
      market.value = data.quote
      stock.value = data.stock
    }
  })
}

function loadSaleStock() {
  return run('stock', async (account, current) => {
    const result = await request<{ stock: Stock }>('stock', account)
    if (current())
      stock.value = result.stock
  })
}

function chooseQuote(value: Quote) {
  if (controlsDisabled.value)
    return
  market.value = value
  confirm.value = null
  sellCount.value = 1
}

function readFriendCodes() {
  const references = new Map<string, ShopReference>()
  const encoder = new TextEncoder()
  const invalidLines: number[] = []
  for (const [index, line] of friendCodes.value.split(/\r?\n/).entries()) {
    if (!line.trim())
      continue
    try {
      const reference = JSON.parse(line)
      const gid = Number(reference?.gid)
      const activityId = Number(reference?.activityId)
      const shareKey = reference?.shareKey
      if (!/^\d+$/.test(String(reference?.gid)) || !Number.isSafeInteger(gid) || gid <= 0
        || !/^\d+$/.test(String(reference?.activityId)) || activityId !== sweetPotatoActivityId
        || typeof shareKey !== 'string' || !shareKey.trim() || encoder.encode(shareKey).length > 256)
        throw new Error()
      references.set(JSON.stringify([activityId, gid, shareKey]), { gid, activityId, shareKey })
    }
    catch {
      invalidLines.push(index + 1)
    }
  }
  return { references: Array.from(references.values()), invalidLines }
}

function waitForComparisonBudget(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, milliseconds)
    signal.addEventListener('abort', finish, { once: true })
  })
}

function pauseComparison() {
  comparisonStop?.abort()
}

function loadComparison(resume = false) {
  return run('compare-shops', async (account, current) => {
    if (!resume) {
      const { references, invalidLines } = readFriendCodes()
      if (!references.length)
        throw new Error(`第 ${invalidLines[0] ?? 1} 行分享码无效，请每行粘贴一个本期铺子分享码`)
      queuedComparison = { references, next: 0, rosterPending: [] }
      comparison.value = { quotes: [], skipped: [], checked: 0, requested: references.length, invalidLines }
      market.value = null
      stock.value = null
      confirm.value = null
    }
    const queue = queuedComparison
    if (!queue)
      return
    if (queue.next >= queue.references.length && queue.rosterPending.length) {
      queue.references = queue.rosterPending
      queue.rosterPending = []
      queue.next = 0
      queue.id = undefined
    }
    const controller = new AbortController()
    comparisonStop = controller
    let lastBudgetPosition = -1
    try {
      while (current() && queuedComparison === queue && !controller.signal.aborted && comparison.value) {
        const before = comparison.value
        const references = queue.references.slice(queue.next, queue.next + friendShopBatchSize)
        if (!references.length)
          break
        const result = await request<ComparisonBatch>('compare-shops', account, {
          references,
          ...(queue.id && { comparisonId: queue.id }),
          more: queue.next + references.length < queue.references.length,
        })
        if (!current() || queuedComparison !== queue)
          return
        const count = result.quotes.length + result.skipped.length
        if (count > references.length || (!result.interrupted && count !== references.length))
          throw new Error('本批铺价回执不完整，请继续比价')
        queue.id = result.comparisonId
        const ranked = [...before.quotes, ...result.quotes]
          .sort((a, b) => b.unitPrice - a.unitPrice || (b.remaining ?? 0) - (a.remaining ?? 0) || a.shop - b.shop)
        const byShop = new Map<number, Quote>()
        for (const quote of ranked) {
          if (!byShop.has(quote.shop))
            byShop.set(quote.shop, quote)
        }
        const quotes = Array.from(byShop.values())
        const rows = references.slice(0, count)
        const checkedShops = new Set(rows.map(row => row.gid))
        const rosterUnavailable = new Set(result.skipped.filter(row => row.reason === 'roster_unavailable').map(row => row.shop))
        const rosterPending = rows.filter(row => rosterUnavailable.has(row.gid))
        queue.rosterPending.push(...rosterPending)
        queue.next += count
        const skipped = new Map([...before.skipped, ...result.skipped]
          .filter(row => !byShop.has(row.shop)).map(row => [`${row.shop}:${row.reason}`, row]))
        for (const shop of checkedShops) {
          if (!rosterUnavailable.has(shop))
            skipped.delete(`${shop}:roster_unavailable`)
        }
        const checked = before.checked + count - rosterPending.length
        comparison.value = { ...before, checked, quotes, skipped: Array.from(skipped.values()) }
        stock.value = result.stock
        market.value = quotes[0] ?? null
        sellCount.value = 1
        if (!result.interrupted)
          continue
        if (!result.retryAfterMs || lastBudgetPosition === queue.next)
          break
        lastBudgetPosition = queue.next
        comparisonWaiting.value = true
        await waitForComparisonBudget(result.retryAfterMs, controller.signal)
        if (current())
          comparisonWaiting.value = false
      }
    }
    finally {
      if (comparisonStop === controller) {
        comparisonStop = null
        comparisonWaiting.value = false
      }
    }
  })
}

async function copyShareCode() {
  const value = shareCode.value
  const account = props.accountId
  const activeGeneration = generation
  const current = () => account === props.accountId && activeGeneration === generation && value === shareCode.value
  if (!value)
    return
  try {
    await navigator.clipboard.writeText(value)
    if (current())
      message.value = '分享码已复制'
  }
  catch {
    if (current()) {
      shareCodeInput.value?.select()
      message.value = '分享码已选中，请复制'
    }
  }
}

function loadCatalog() {
  confirm.value = null
  return run('catalog', async (account, current) => {
    const data = await request<{ catalog: Goods[], stock: Stock }>('catalog', account)
    if (current()) {
      goods.value = data.catalog
      stock.value = data.stock
    }
  })
}

function loadRecords() {
  confirm.value = null
  return run('records', async (account, current) => {
    const result = await request<Row[]>('records', account)
    if (current())
      records.value = result
  })
}

function loadPlots() {
  confirm.value = null
  return run('plots', async (account, current) => {
    const result = await request<Plots>('plots', account)
    if (current()) {
      plots.value = result
      landId.value = null
    }
  })
}

function write(action: Action) {
  if (controlsDisabled.value)
    return
  const body: Record<string, unknown> = {}
  if (action === 'sale') {
    if (confirm.value !== 'sale' || !market.value || !stock.value || sellCount.value > maxSale.value)
      return
    Object.assign(body, { shop: market.value.shop, reference: market.value.reference, count: sellCount.value,
      unitPrice: market.value.unitPrice, potatoes: stock.value.potatoes })
  }
  if (action === 'share-shop') {
    if (confirm.value !== 'share-shop')
      return
    body.confirmed = true
    shareCode.value = ''
  }
  if (action === 'exchange') {
    if (confirm.value !== 'exchange' || !selectedGoods.value || !stock.value || exchangeCount.value > maxExchange.value)
      return
    Object.assign(body, { index: selectedGoods.value.index, count: exchangeCount.value, unitPrice: selectedGoods.value.unitPrice, coins: stock.value.coins })
  }
  if (action === 'plantCrop' || action === 'harvestCrop') {
    if (confirm.value !== action || plotAction.value !== action || !landId.value)
      return
    body.landId = landId.value
  }
  confirm.value = null
  return run(action, async (account, current) => {
    try {
      const result = await request<{ proceeds?: number, cost?: number, amount?: number, count?: number, landId?: number, potatoes?: number,
        reference?: ShopReference, grant?: { itemId: number, count: number } | null }>(action, account, body)
      if (current()) {
        if (action === 'share-shop') {
          if (!result.reference)
            throw new Error('分享回执未确认，请先核对活动状态')
          shareCode.value = JSON.stringify(result.reference)
          message.value = result.grant ? `分享码已生成，活动回执发放道具 × ${result.grant.count}` : '店铺分享码已生成'
          return
        }
        const feedback = {
          seeds: `已领取红薯种子 × ${result.count}`,
          dividend: `已领取分红 ${result.amount} 福气币`,
          sale: `已售出 ${result.count} 个蜜薯，获得 ${result.proceeds} 福气币`,
          exchange: `兑换已确认，使用 ${result.cost} 福气币`,
          plantCrop: `${result.landId} 号地已种下红薯`,
          harvestCrop: `${result.landId} 号地已收获红薯，获得 ${result.potatoes ?? 0} 个蜜薯`,
        }
        message.value = feedback[action]
      }
    }
    finally {
      if (current()) {
        market.value = null
        comparison.value = null
        queuedComparison = null
        stock.value = null
        goods.value = null
        exchangeIndex.value = null
        if (action === 'plantCrop' || action === 'harvestCrop') {
          plots.value = null
          landId.value = null
        }
        emit('changed')
      }
    }
  })
}
</script>

<template>
  <div class="space-y-3">
    <div v-if="section === 'grow'" class="grid gap-3 lg:grid-cols-2">
      <section :class="cardClass">
        <h3 class="font-semibold">今日红薯种子</h3>
        <p class="mb-3 mt-1 text-sm text-gray-600 dark:text-gray-300">
          {{ seedsClaimed === true ? '今日种子已领取。' : seedsClaimed === false ? '领取种子后即可在空地种植。' : '领种状态待确认，请刷新活动状态。' }}
        </p>
        <BaseButton type="button" variant="primary" class="min-h-11" :loading="working === 'seeds'" :disabled="controlsDisabled || seedsClaimed !== false" @click="write('seeds')">
          领取今日种子
        </BaseButton>
      </section>
      <section :class="cardClass">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h3 class="font-semibold">农田</h3>
          <BaseButton type="button" variant="outline" class="min-h-11" :loading="working === 'plots'" :disabled="controlsDisabled" @click="loadPlots">读取当前土地</BaseButton>
        </div>
        <p v-if="!plots" class="mt-3" :class="infoClass">读取后可选择空地种植，或收获成熟红薯。</p>
        <p v-else-if="!plots.empty.length && !plots.ready.length" class="mt-3" :class="infoClass">暂无可种空地或已成熟红薯。</p>
        <div v-else class="mt-3 space-y-2">
          <label for="sweet-potato-land" class="block text-sm font-medium">土地</label>
          <div class="flex flex-wrap gap-2">
            <select id="sweet-potato-land" v-model="landId" :class="fieldClass" class="w-full sm:w-auto" :disabled="controlsDisabled">
              <option :value="null">选择土地</option>
              <option v-for="id in plots.empty" :key="id" :value="id">{{ id }} 号地 · 可种</option>
              <option v-for="id in plots.ready" :key="id" :value="id">{{ id }} 号地 · 红薯成熟</option>
            </select>
            <BaseButton type="button" variant="primary" class="min-h-11" :disabled="controlsDisabled || !plotAction" @click="preview(plotAction, $event)">
              {{ plotAction === 'harvestCrop' ? '收获红薯' : '种植红薯' }}
            </BaseButton>
          </div>
        </div>
      </section>
    </div>

    <section v-else-if="section === 'market'" :class="cardClass">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h3 class="font-semibold">出售蜜薯</h3>
        <BaseButton type="button" variant="outline" class="min-h-11" :loading="working === 'quote'" :disabled="controlsDisabled" @click="loadQuote">查询自家铺价</BaseButton>
      </div>
      <form class="mt-3 space-y-2" @submit.prevent="loadComparison()">
        <label for="sweet-potato-shop" class="block text-sm font-medium">好友铺价对比</label>
        <textarea id="sweet-potato-shop" v-model="friendCodes" :class="fieldClass" class="w-full" rows="2"
          placeholder="每行一个好友铺子分享码" :disabled="controlsDisabled" />
        <div class="flex flex-wrap gap-2">
          <BaseButton type="submit" variant="outline" class="min-h-11" :disabled="controlsDisabled || !friendCodes.trim()">比较好友收购价</BaseButton>
          <BaseButton v-if="working === 'compare-shops'" type="button" variant="outline" class="min-h-11" @click="pauseComparison">暂停后续批次</BaseButton>
          <BaseButton v-else-if="comparison && comparison.checked < comparison.requested" type="button" variant="outline" class="min-h-11"
            :disabled="controlsDisabled" @click="loadComparison(true)">继续比价</BaseButton>
        </div>
      </form>
      <div v-if="comparison" class="mt-3 space-y-2 text-sm">
        <p role="status" :class="infoClass">
          已查 {{ comparison.checked }} / {{ comparison.requested }} 份好友铺子分享码。
          {{ comparisonWaiting ? '正在等待请求额度恢复。' : comparison.checked < comparison.requested && working !== 'compare-shops' ? '当前显示已返回的结果，可继续查询。' : '' }}
        </p>
        <p v-if="comparison.invalidLines.length" :class="infoClass">
          {{ comparison.invalidLines.length }} 行分享码无效，首个在第 {{ comparison.invalidLines[0] }} 行。
        </p>
        <p v-if="!comparison.quotes.length && comparison.checked === comparison.requested" :class="infoClass">本次未取得可出售的好友报价。</p>
        <div v-if="comparison.quotes.length" class="flex flex-wrap gap-2">
          <BaseButton v-for="(row, index) in comparison.quotes" :key="row.shop" type="button" variant="outline"
            :disabled="controlsDisabled" :aria-pressed="market?.shop === row.shop" @click="chooseQuote(row)">
            {{ index === 0 ? '已查最高 · ' : '' }}{{ row.name || row.shop }} · {{ row.unitPrice }} 福气币
          </BaseButton>
        </div>
        <p v-for="row in comparison.skipped" :key="`${row.shop}:${row.reason}`">{{ row.shop }} · {{ skippedReasons[row.reason] }}</p>
      </div>
      <div v-if="market" class="mt-3" :class="infoClass">
        <p class="font-semibold">{{ market.name || '所选铺子' }} · {{ market.unitPrice }} 福气币/个</p>
        <p class="mt-1">
          {{ !stock ? '背包库存待确认。' : stock.potatoes === 0 ? '背包暂无可售蜜薯。' : market.acceptsSales === false ? '铺子暂不收购。' : market.acceptsSales !== true || market.remaining === null ? '收购额度待确认，请重新查询。' : `当前可售 ${maxSale} 个蜜薯。` }}
        </p>
        <BaseButton v-if="!stock" type="button" variant="outline" class="mt-2 min-h-11"
          :loading="working === 'stock'" :disabled="controlsDisabled" @click="loadSaleStock">查询背包库存</BaseButton>
      </div>
      <div v-if="maxSale > 0" class="mt-3 space-y-2">
        <label for="sweet-potato-sale-count" class="block text-sm font-medium">出售数量</label>
        <div class="flex flex-wrap gap-2">
          <input id="sweet-potato-sale-count" v-model.number="sellCount" type="number" min="1" :max="maxSale" :class="fieldClass" class="w-20" :disabled="controlsDisabled">
          <BaseButton type="button" variant="outline" class="min-h-11" :disabled="controlsDisabled" @click="sellCount = maxSale">最大</BaseButton>
          <BaseButton type="button" variant="primary" class="min-h-11" :disabled="controlsDisabled || !Number.isInteger(sellCount) || sellCount < 1 || sellCount > maxSale" @click="preview('sale', $event)">预览出售</BaseButton>
        </div>
      </div>
    </section>

    <section v-else-if="section === 'rewards'" :class="cardClass">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h3 class="font-semibold">奖励目录</h3>
        <BaseButton type="button" variant="outline" class="min-h-11" :loading="working === 'catalog'" :disabled="controlsDisabled" @click="loadCatalog">读取兑换目录</BaseButton>
      </div>
      <p v-if="!goods?.length" class="mt-3" :class="infoClass">
        {{ goods ? '暂无可显示的兑换商品。' : '读取后可查看商品、价格和本次可换数量。' }}
      </p>
      <div v-else class="mt-3 space-y-3">
        <div class="grid gap-2">
          <label for="sweet-potato-goods" class="text-sm font-medium">兑换商品</label>
          <select id="sweet-potato-goods" v-model="exchangeIndex" :class="fieldClass" class="w-full sm:max-w-md" :disabled="controlsDisabled">
            <option :value="null">选择商品</option>
            <option v-for="row in goods" :key="row.index" :value="row.index">
              {{ row.name || `第 ${row.index} 档（商品待核实）` }} · {{ row.unitPrice }} 福气币
            </option>
          </select>
        </div>
        <p v-if="selectedGoods" :class="infoClass">
          {{ !selectedGoods.name || selectedGoods.limit === null ? '商品或兑换额度待确认。' : `当前可兑换 ${maxExchange} 份 · 余额 ${stock?.coins ?? 0} 福气币` }}
        </p>
        <div v-if="maxExchange > 0" class="space-y-2">
          <label for="sweet-potato-exchange-count" class="block text-sm font-medium">兑换份数</label>
          <div class="flex flex-wrap gap-2">
            <input id="sweet-potato-exchange-count" v-model.number="exchangeCount" type="number" min="1" :max="maxExchange" :class="fieldClass" class="w-20" :disabled="controlsDisabled">
            <BaseButton type="button" variant="primary" class="min-h-11" :disabled="controlsDisabled || !Number.isInteger(exchangeCount) || exchangeCount < 1 || exchangeCount > maxExchange" @click="preview('exchange', $event)">预览兑换</BaseButton>
          </div>
        </div>
      </div>
    </section>

    <section v-if="confirm" ref="confirmation" class="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950 focus:outline-amber-700 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-100" tabindex="-1" aria-label="操作预览" @keydown.esc.stop.prevent="cancelPreview">
      <p v-if="confirm === 'sale'">向 {{ market?.name || (market?.reference ? market.shop : '自家铺子') }} 出售 {{ sellCount }} 个蜜薯，预计获得 {{ sellCount * (market?.unitPrice ?? 0) }} 福气币。</p>
      <p v-else-if="confirm === 'exchange'">兑换 {{ exchangeCount }} 份，预计使用 {{ exchangeCount * (selectedGoods?.unitPrice ?? 0) }} 福气币。</p>
      <p v-else-if="confirm === 'plantCrop'">使用 1 颗红薯种子，在 {{ landId }} 号地种植。</p>
      <p v-else-if="confirm === 'share-shop'">生成本期活动的店铺分享码。重新生成可能使旧码失效。</p>
      <p v-else>收获 {{ landId }} 号地的成熟红薯。</p>
      <div class="mt-3 flex flex-wrap gap-2">
        <BaseButton type="button" variant="primary" class="min-h-11" :disabled="controlsDisabled" @click="write(confirm)">确认操作</BaseButton>
        <BaseButton type="button" variant="outline" class="min-h-11" @click="cancelPreview">取消</BaseButton>
      </div>
    </section>

    <section v-if="section === 'market'" :class="cardClass">
      <div class="mb-3 border-b border-gray-200 pb-3 dark:border-gray-700">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h3 class="font-semibold">分享我的铺子</h3>
          <BaseButton type="button" variant="outline" class="min-h-11" :loading="working === 'share-shop'"
            :disabled="controlsDisabled" @click="preview('share-shop', $event)">生成分享码</BaseButton>
        </div>
        <div v-if="shareCode" class="mt-2 flex flex-wrap gap-2">
          <input ref="shareCodeInput" :value="shareCode" :class="fieldClass" class="flex-1" aria-label="店铺分享码" readonly>
          <BaseButton type="button" variant="outline" @click="copyShareCode">复制分享码</BaseButton>
        </div>
      </div>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 class="font-semibold">铺子分红</h3>
          <p class="mt-1 text-sm text-gray-600 dark:text-gray-300">{{ pendingDividend == null ? '待领分红尚未确认' : `待领 ${pendingDividend} 福气币` }}</p>
        </div>
        <BaseButton type="button" variant="primary" class="min-h-11" :loading="working === 'dividend'" :disabled="controlsDisabled || !(Number(pendingDividend) > 0)" @click="write('dividend')">领取分红</BaseButton>
      </div>
      <div class="mt-3 border-t border-gray-200 pt-3 dark:border-gray-700">
        <BaseButton type="button" variant="outline" class="min-h-11" :loading="working === 'records'" :disabled="controlsDisabled" @click="loadRecords">查询收购记录</BaseButton>
        <div v-if="records" class="mt-3" :class="infoClass">
          <p v-if="records.length === 0">暂无收购记录。</p>
          <ul v-else class="divide-y divide-gray-200 dark:divide-gray-700">
            <li v-for="(row, index) in records" :key="index" class="py-2">
              <span class="font-medium">{{ row.seller || '农友' }}</span> · 蜜薯 {{ row.count ?? '未知' }} 个 · 分红 {{ row.dividend ?? '未知' }}
            </li>
          </ul>
        </div>
      </div>
    </section>

    <template v-if="feedbackSection === section">
      <p v-if="error" class="break-words rounded-lg bg-red-50 px-3 py-2.5 text-sm text-red-800 dark:bg-red-950/30 dark:text-red-200" role="alert">{{ error }}</p>
      <p v-if="message" class="break-words rounded-lg bg-green-50 px-3 py-2.5 text-sm text-green-800 dark:bg-green-950/30 dark:text-green-200" role="status">{{ message }}</p>
    </template>
  </div>
</template>
