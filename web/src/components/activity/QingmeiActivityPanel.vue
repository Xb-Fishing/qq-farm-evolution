<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import api from '@/api'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseSwitch from '@/components/ui/BaseSwitch.vue'
import { panelTransport } from '@/composables/useGamePanel'

const props = defineProps<{ accountId: string, receiptAt?: number, harvestAt?: number }>()

const data = ref<any>(null)
const loading = ref(false)
const busy = ref(false)
const error = ref('')
const notice = ref('')
const defaults = { revision: 0, claim: false, plant: false, brew: false, share: false, rounds: 3 }
const includeShare = ref(false)
const settingsError = ref('')
const editing = ref(false)
type SeedPack = { currencyId: number, goodsId: number, name: string, max: number, spent: number }
const supplyCurrency = ref(0)
const supplyLimit = ref(0)
const settings = ref({ ...defaults, fruitLimit: '', fruitReserve: '' })
const savedPolicy = computed(() => {
  const policy = data.value?.policy
  return {
    ...defaults,
    ...policy,
    rounds: policy?.rounds ?? defaults.rounds,
    fruitLimit: String(policy?.fruitLimit ?? ''),
    fruitReserve: String(policy?.fruitReserve ?? ''),
  }
})
const policyDirty = computed(() => JSON.stringify(settings.value) !== JSON.stringify(savedPolicy.value))
const selectedSteps = computed(() => {
  const policy = settings.value
  return [policy.claim, policy.plant, policy.brew, policy.share].filter(Boolean).length
})
function restoreSettings() {
  settings.value = { ...savedPolicy.value }
  settingsError.value = ''
}
watch(data, (state) => {
  includeShare.value = false
  settingsError.value = ''
  editing.value = false
  supplyCurrency.value = state?.seedSupply?.currencyId || 0
  supplyLimit.value = state?.seedSupply?.limit || 0
  restoreSettings()
}, { flush: 'sync' })
let generation = 0
let alive = true

const claimed = computed(() => !!data.value?.dailySeed?.claimed)
const ingredients = computed<any[]>(() => Array.isArray(data.value?.ingredients) ? data.value.ingredients : [])
const supply = computed(() => data.value?.seedSupply)
const packs = computed<SeedPack[]>(() => {
  const source = supply.value
  if (!source || source.price !== 60 || source.seeds !== 12 || !Array.isArray(source.packs)) return []
  const valid = source.packs.filter((p: SeedPack) =>
    ((p?.currencyId === 1002 && p.goodsId === 10007 && p.name === '点券' && p.max === 420)
      || (p?.currencyId === 1004 && p.goodsId === 10008 && p.name === '钻石' && p.max === 360))
    && Number.isSafeInteger(p.spent) && p.spent >= 0 && p.spent <= p.max && p.spent % 60 === 0)
  return valid.length === 2 && valid[0].currencyId !== valid[1].currencyId ? valid : []
})
const activePack = computed(() => packs.value.find(x => x.currencyId === supply.value?.currencyId))
const pickedPack = computed(() => packs.value.find(x => x.currencyId === supplyCurrency.value))
const limits = computed(() => {
  const p = pickedPack.value
  if (!p) return []
  return Array.from({ length: (p.max - p.spent) / 60 }, (_, i) => p.spent + 60 * (i + 1))
})
const canSupply = computed(() => supply.value?.open === true && supply.value.pending === false
  && !supply.value.blocked && packs.value.length > 0 && data.value?.policy?.claim && data.value.policy.plant
  && data.value.guide?.sow && data.value.guide.autoPlant && data.value.guide.autoHarvest
  && !data.value.dailySeed.closed)
const changedSupply = computed(() => pickedPack.value && limits.value.includes(supplyLimit.value)
  && (supplyCurrency.value !== supply.value.currencyId || supplyLimit.value !== supply.value.limit))

function selectPack(p: SeedPack) {
  if (!canSupply.value || p.max <= p.spent) return
  editing.value = true
  supplyCurrency.value = p.currencyId
  supplyLimit.value = p.currencyId === supply.value.currencyId && supply.value.limit > p.spent
    ? supply.value.limit : p.spent + 60
}
function saveSupply() {
  const p = pickedPack.value
  if (!p || !canSupply.value || !changedSupply.value || busy.value || loading.value) return
  const seedSupply = { currencyId: p.currencyId, goodsId: p.goodsId, limit: supplyLimit.value, price: 60, seeds: 12 }
  if (!window.confirm('仅在今日免费种子已领、背包无种且有空地时，自动用 60 ' + p.name + ' 购买 12 粒黑布林种子。'
    + '每天最多 1 份，本期累计上限 ' + seedSupply.limit + ' ' + p.name + '（已用 ' + p.spent
    + '），不换币种。保存时不下单。确认授权？')) return
  void act('/policy', { policy: { revision: data.value.policy.revision }, seedSupply, authorizeSeedPurchase: true }, '已保存缺种补给')
}
function stopSupply() {
  if (!supply.value?.currencyId || busy.value || loading.value) return
  void act('/policy', { policy: { revision: data.value.policy.revision }, seedSupply: { currencyId: 0 } }, '已关闭缺种补给')
}
function quantityOf(items: any[]) {
  return items.reduce((sum: bigint, row: any) => sum + (/^[1-9]\d*$/.test(row?.count) ? BigInt(row.count) : 0n), 0n)
}
const total = computed(() => quantityOf(ingredients.value))
const protectedCount = computed(() => quantityOf(ingredients.value.filter(x => x.priceFactor === null)))
const bonusCount = computed(() => quantityOf(ingredients.value.filter(x => x.priceFactor > 1)))

watch(() => props.accountId, () => {
  ++generation
  busy.value = false
  loading.value = false
  data.value = null
  error.value = ''
  notice.value = ''
  void refresh()
}, { immediate: true })

onBeforeUnmount(() => { alive = false; ++generation })

function checkedSnapshot(next: any) {
  const seed = next?.dailySeed
  const policy = next?.policy
  if (next?.active !== true || next.activityId !== '2026121702' || next.dailyActivityId !== '2026121701'
    || typeof next.stamp !== 'string' || !next.stamp.trim()
    || !Number.isSafeInteger(policy?.revision) || policy.revision < 0
    || ![policy.claim, policy.plant, policy.brew, policy.share, seed?.closed, seed?.known].every(x => typeof x === 'boolean')
    || (!seed.closed && typeof seed.claimed !== 'boolean')
    || !next.actions || typeof next.actions !== 'object' || Array.isArray(next.actions)
    || Object.values(next.actions).some((action: any) => typeof action?.enabled !== 'boolean'))
    throw new Error('本期活动数据不完整，请刷新后再操作')
  return next
}

const canClaim = computed(() => data.value?.dailySeed?.known === true && !data.value.dailySeed.closed
  && !claimed.value && data.value.actions.claimSeed?.enabled === true)

async function load(): Promise<any> {
  const turn = generation
  const response = await api.get('/api/activity/qingmei', {
    ...panelTransport(props.accountId, () => turn === generation && alive),
    timeout: 30000,
  })
  if (turn !== generation || !alive)
    return null
  if (response.data?.ok !== true)
    throw new Error(response.data?.error || '读取琼酿换万金失败')
  return checkedSnapshot(response.data.data)
}

async function refresh() {
  if (!props.accountId || loading.value || busy.value)
    return
  const turn = generation
  loading.value = true
  error.value = ''
  try {
    const next = await load()
    if (turn === generation && alive) data.value = next
  }
  catch (cause: any) {
    if (turn !== generation || !alive) return
    data.value = null
    error.value = cause?.response?.data?.error || cause?.message || '读取失败'
  }
  finally { if (turn === generation) loading.value = false }
}

async function act(path: string, body: Record<string, unknown>, label: string) {
  if (!props.accountId || busy.value || loading.value || !data.value?.stamp)
    return
  const turn = generation
  busy.value = true
  error.value = ''
  notice.value = ''
  let confirmed = false
  try {
    const response = await api.post(`/api/activity/qingmei${path}`, { ...body, confirm: true, stamp: data.value.stamp }, {
      ...panelTransport(props.accountId, () => alive && turn === generation),
      timeout: 60000,
    })
    if (turn !== generation || !alive) return
    if (response.data?.ok !== true)
      throw new Error(response.data?.error || '操作失败')
    confirmed = true
    notice.value = response.data?.data?.message || label
    const snapshot = response.data?.data?.snapshot ?? await load()
    if (turn !== generation || !alive) return
    data.value = checkedSnapshot(snapshot)
  }
  catch (cause: any) {
    if (turn !== generation || !alive) return
    if (!confirmed && path === '/daily-seed/claim') {
      // The grant can arrive before the HTTP response. Read it once,
      // without repeating the claim or crossing an account change.
      const next = await load().catch(() => null)
      if (turn !== generation || !alive) return
      if (next && !next.dailySeed.closed && (next.dailySeed.claimed || next.dailySeed.verifying === true)) {
        data.value = next
        return
      }
    }
    data.value = null
    const detail = cause?.response?.data?.error || cause?.message
    error.value = confirmed ? '状态刷新失败，请刷新。' : detail || '操作失败'
  }
  finally { if (turn === generation) busy.value = false }
}

const managed = computed(() => {
  const p = data.value?.policy
  return p && (p.claim || p.plant || p.brew || p.share)
})
const fieldLabel = computed(() => {
  const field = data.value?.guide?.field
  if (!field?.count || !field.nextAt)
    return ''
  const at = new Date(field.nextAt * 1000).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
  })
  return '在田 ' + field.count + ' 株 · 最早 ' + at + ' 成熟（北京）'
})
const period = computed(() => {
  const guide = data.value?.guide
  if (!guide || ![guide.stopSeedAt, guide.lastSowBefore, guide.closeAt].every(Number.isSafeInteger)
    || !(guide.stopSeedAt > 0 && guide.stopSeedAt < guide.lastSowBefore && guide.lastSowBefore < guide.closeAt
      && guide.closeAt < 4102444800)) return null
  const beijing = (sec: number) => new Date((sec + 28800) * 1000).toISOString().slice(5, 16).replace('-', '/').replace('T', ' ')
  return {
    seeds: beijing(guide.stopSeedAt),
    lastSow: beijing(guide.lastSowBefore - 1),
    end: beijing(guide.closeAt - 1),
    hours: guide.baseSeconds / 3600,
  }
})

type ReceiptLine = { at: number, time: string, kind: string, label: string, detail: string, settled: boolean }

function receiptLine(row: any): ReceiptLine[] {
  const recovered = row?.action === 'claimSeed' && row.recovered === true
  if (!Number.isSafeInteger(row?.at) || row.at <= 0 || row.at > 4102444800000
    || (typeof row.auto !== 'boolean' && !(recovered && row.auto === null)) || !/^[1-9]\d{0,18}$/.test(row.amount)) return []
  const time = new Date(row.at + 28800000).toISOString().slice(5, 19).replace('-', '/').replace('T', ' ')
  const origin = row.auto === null ? '' : row.auto ? '托管' : '手动'
  const base = { at: row.at, time, kind: recovered ? origin + '补核' : origin, settled: row.action === 'settle' }
  if (row.action === 'claimSeed' && row.amount === '24')
    return [{ ...base, label: '每日领种', detail: recovered ? '24 粒已领取' : '+24 粒种子' }]
  if (row.action === 'start' && /^[1-9]\d{0,18}$/.test(row.base))
    return [{ ...base, label: '投入 ' + row.amount + ' 个黑布林', detail: '底价 ' + row.base + ' 金豆豆' }]
  if (row.action === 'continue' && [1, 2, 3].includes(row.round))
    return [{ ...base, label: '第 ' + row.round + ' 轮报价' + (row.doubled === true ? ' · 暴击' : ''), detail: row.amount + ' 金豆豆' }]
  if (row.action === 'settle')
    return [{ ...base, label: '分享出售', detail: '+' + row.amount + ' 金豆豆' }]
  return []
}
const receipts = computed<ReceiptLine[]>(() => {
  const rows = data.value?.receipts
  return Array.isArray(rows) ? rows.slice(-12).reverse().flatMap(receiptLine) : []
})

const latestReceipt = computed(() => receipts.value[0])
const highestQuote = computed(() => {
  const totals: unknown[] = Array.isArray(data.value?.quoteTotals) ? data.value.quoteTotals : []
  return [...totals, data.value?.quote?.totalGold].reduce<bigint>((best, item) => {
    if (!/^[1-9]\d{0,18}$/.test(String(item))) return best
    const value = BigInt(String(item))
    return value > best ? value : best
  }, 0n).toString()
})

// Each completed patrol publishes a clock value. Only request the corresponding
// local snapshot. Never poll the game or replace a user's unsaved choices.
const unseen = computed(() => Number.isSafeInteger(props.receiptAt) && Number(props.receiptAt) > (data.value?.lastResult?.at || 0))
watch([() => props.receiptAt, loading, busy, editing, () => props.accountId], (_, __, onCleanup) => {
  const state = data.value
  if (!state || !unseen.value || loading.value || busy.value || editing.value || error.value) return
  const turn = generation
  let valid = true
  const current = () => valid && alive && turn === generation && state === data.value
    && !loading.value && !busy.value && !editing.value && !error.value
  const read = async () => {
    if (!current() || (typeof document !== 'undefined' && document.hidden)) return
    if (typeof document !== 'undefined') document.removeEventListener?.('visibilitychange', read)
    try {
      const response = await api.get('/api/activity/qingmei/progress', {
        ...panelTransport(props.accountId, current), timeout: 6000,
      })
      const fresh = response.data?.data
      if (!current() || !response.data?.ok || !Number.isSafeInteger(fresh?.lastResult?.at)
        || fresh.lastResult.at < Number(props.receiptAt) || fresh.policy?.revision !== state.policy.revision) return
      data.value = checkedSnapshot(fresh)
    }
    catch { /* Keep the latest complete view. A new receipt can replace it. */ }
  }
  if (typeof document !== 'undefined' && document.hidden) document.addEventListener?.('visibilitychange', read)
  else void read()
  onCleanup(() => {
    valid = false
    if (typeof document !== 'undefined') document.removeEventListener?.('visibilitychange', read)
  })
}, { flush: 'post' })

// An expected harvest is a hint to re-read inventory once. A user can keep
// editing an unsaved budget or considering a quote across that transition.
let lastBoundaryRead = 0
let lastEarlyRead = 0
watch(() => props.accountId, () => {
  lastBoundaryRead = 0
  lastEarlyRead = 0
}, { flush: 'sync' })
watch(data, (state, _, onCleanup) => {
  const guide = state?.guide
  if (!Number.isSafeInteger(guide?.serverNow) || state.quote) return
  const harvest = guide.autoHarvest && guide.field?.count ? guide.field.nextAt : 0
  const at = [harvest, guide.sow ? guide.lastSowBefore : 0]
    .filter(n => Number.isSafeInteger(n) && n > guide.serverNow && n - guide.serverNow <= 86400 && n !== lastBoundaryRead)
    .sort((a, b) => a - b)[0]
  if (!at) return
  const turn = generation
  let due = false
  let early = 0
  const safe = () => alive && turn === generation && state === data.value && !loading.value && !busy.value
    && !editing.value && !error.value && (typeof document === 'undefined' || !document.hidden)
  const readOnce = () => {
    if (!due || !safe()) return
    due = false
    if (early) lastEarlyRead = early
    else lastBoundaryRead = at
    void load().then((next) => {
      if (next && safe()) data.value = next
    }).catch(() => {
      if (safe()) error.value = '到点后未能读取最新库存，请刷新。'
    })
  }
  const fire = () => {
    due = true
    readOnce()
  }
  const delay = (at - guide.serverNow + (at === harvest ? 5 : 1)) * 1000
  const scheduled = Date.now() + delay
  let timer = setTimeout(fire, delay)
  // Advance this read for a real early harvest only. A patrol receipt
  // replaces the snapshot and cancels the timer before we read again.
  const stopHarvest = watch(() => props.harvestAt, (signal) => {
    if (at !== harvest || due || early || !Number.isSafeInteger(signal) || !Number.isSafeInteger(guide.harvestAt)
      || Number(signal) <= Math.max(lastEarlyRead, guide.harvestAt)) return
    const wait = state.policy.brew ? 8000 : 5000
    if (scheduled <= Date.now() + wait) return
    early = Number(signal)
    clearTimeout(timer)
    timer = setTimeout(fire, wait)
  }, { immediate: true })
  const stop = watch([loading, busy, editing], readOnce)
  if (typeof document !== 'undefined') document.addEventListener?.('visibilitychange', readOnce)
  onCleanup(() => {
    clearTimeout(timer)
    stopHarvest()
    stop()
    if (typeof document !== 'undefined') document.removeEventListener?.('visibilitychange', readOnce)
  })
})

const suggested = computed(() => {
  const state = data.value
  const guide = state?.guide
  const budget = guide?.budget
  const usage = state?.fruitUsage
  if (!state?.policy || state.policy.plant || state.policy.brew || state.policy.share
    || state.pending || state.balance == null || !budget
    || !Number.isSafeInteger(usage?.used) || usage.used < 0 || usage.pending !== 0
    || !Number.isSafeInteger(budget.limit) || budget.limit <= usage.used
    || !Number.isSafeInteger(budget.reserve) || budget.reserve < 0 || ![1, 2, 3].includes(budget.rounds))
    return null
  const policy = {
    revision: state.policy.revision,
    claim: state.dailySeed?.closed === false,
    plant: guide.sow && guide.autoPlant,
    brew: true,
    share: includeShare.value,
    rounds: budget.rounds,
    fruitLimit: budget.limit,
    fruitReserve: budget.reserve,
  }
  const actions = [policy.claim && '每日领种', policy.plant && '空地优先播种', '自动酿造'].filter(Boolean).join('、')
  return { policy, actions }
})
function enableSuggested() {
  const plan = suggested.value
  if (!plan)
    return
  const { actions, policy } = plan
  const sale = policy.share ? '到达目标后向游戏上报分享并出售（1.5 倍）' : '保留报价，手动出售'
  if (!window.confirm(actions + '。可使用已有和后续收获的未锁定黑布林，本期累计投入上限 '
    + policy.fruitLimit + ' 个，优先投入售价加成高的批次，最少留存 ' + policy.fruitReserve + ' 个，目标第 ' + policy.rounds + ' 轮。' + sale + '。不购买种子。'))
    return
  void act('/policy', { policy, plant: policy.plant, useStock: true, share: policy.share }, '已启用推荐托管')
}
function seedsOnly() {
  if (!managed.value && data.value?.policy && !data.value.dailySeed.closed)
    void act('/policy', { policy: { revision: data.value.policy.revision, claim: true } }, '已启用每日领种')
}

function disablePolicy() {
  if (!data.value?.policy) return
  const policy = { revision: data.value.policy.revision, claim: false, plant: false, brew: false, share: false }
  void act('/policy', { policy }, '已停止本期托管')
}
function clearLimits() {
  const current = data.value?.policy
  if (!current || current.brew || current.share || data.value.pending) return
  if (window.confirm('清除已保存的投入上限和留存数量？本期已用数量将保留。'))
    void act('/policy', { policy: { revision: current.revision }, clearLimits: true }, '已清除用量设置')
}

function savePolicy() {
  if (!data.value?.policy) return
  const old = data.value.policy
  const { fruitLimit, fruitReserve, ...options } = settings.value
  settingsError.value = ''
  const fields = { fruitLimit, fruitReserve }
  const amounts: { fruitLimit?: number, fruitReserve?: number } = {}
  for (const field of ['fruitLimit', 'fruitReserve'] as const) {
    const raw = fields[field]
    if (raw === '' && old[field] == null) continue
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
      settingsError.value = '黑布林上限和留存须为非负整数'
      return
    }
    amounts[field] = Number(raw)
  }
  const policy = { ...options, ...amounts }
  if (policy.brew && !old.brew && (policy.fruitLimit == null || policy.fruitReserve == null)) {
    settingsError.value = '开启自动酿造须填写本期上限和最少留存'
    return
  }
  const plant = policy.plant && !old.plant
  if (plant && !window.confirm('允许已启用的自动巡田优先在空地播种已有黑布林种子？')) return
  const useStock = (policy.fruitLimit != null && (old.fruitLimit == null || policy.fruitLimit > old.fruitLimit))
    || (policy.fruitReserve != null && (old.fruitReserve == null || policy.fruitReserve < old.fruitReserve))
    || (policy.brew && (!old.brew || old.rounds == null || policy.rounds > old.rounds))
  const share = policy.share && !old.share
  if (useStock && !window.confirm(`确认本期酿造授权？累计投入上限 ${policy.fruitLimit ?? '未设置'}，最少留存 ${policy.fruitReserve ?? '未设置'}，目标第 ${policy.rounds} 轮。`)) return
  if (share && !window.confirm('允许本期托管达到目标后向游戏上报分享并出售？')) return
  void act('/policy', { policy, plant, useStock, share }, '已保存托管设置')
}
function claimSeed() {
  if (canClaim.value)
    void act('/daily-seed/claim', {}, '已领取今日黑布林种子')
}
function startSelected() {
  const offer = data.value?.selection
  if (!offer?.count || !Array.isArray(offer.items) || quantityOf(offer.items) !== BigInt(offer.count))
    return
  if (!window.confirm('手动投入 ' + offer.count + ' 个黑布林，留存 ' + offer.left + ' 个。优先选售价加成高的批次，跳过特殊变异。手动投入不计入托管用量。确认酿造？'))
    return
  void act('/brew/start', { ingredients: offer.items.map(({ uid, count }: any) => ({ uid, count })) }, '已开始酿造')
}
function startBrew() {
  const all = data.value?.policy?.fruitReserve ? '将用尽可选库存，不保留托管设置的数量。' : ''
  const warning = all + (protectedCount.value ? '其中含托管保留的特殊变异 ' + protectedCount.value + ' 个。' : '')
  if (total.value <= 0n || !window.confirm(`投入全部 ${total.value} 个黑布林开始酿造？` + warning)) return
  void act('/brew/start', { ingredients: ingredients.value.map((item: any) => ({ uid: item.uid, count: item.count })) }, '已开始酿造')
}
function continueBrew() { void act('/brew/continue', {}, '已继续酿造') }
function settleBrew() {
  if (window.confirm('确认向游戏上报分享并出售本轮紫琼酿？'))
    void act('/brew/settle', { share: true }, '已出售')
}
defineExpose({ refresh })
</script>

<template>
  <section id="qingmei" class="overflow-hidden rounded-2xl border border-violet-400/20 bg-white shadow-sm dark:bg-gray-800">
    <div class="plum-heading relative px-5 py-6 text-white sm:px-7 sm:pr-44">
      <svg class="pointer-events-none absolute right-3 top-2 h-16 w-20 sm:right-7 sm:top-3 sm:h-28 sm:w-36" viewBox="0 0 144 112" aria-hidden="true">
        <defs>
          <radialGradient id="fruitGlow" cx=".33" cy=".23" r=".82">
            <stop stop-color="#dfb8f3" /><stop offset=".37" stop-color="#a36cc9" /><stop offset="1" stop-color="#53265b" />
          </radialGradient>
        </defs>
        <ellipse cx="72" cy="93" rx="50" ry="7" fill="#301035" opacity=".23" />
        <path d="M63 52Q53 22 88 10M92 56Q72 42 75 19" fill="none" stroke="#f1d3a0" stroke-width="4" stroke-linecap="round" />
        <path d="M76 21Q107 3 126 23Q93 45 76 21" fill="#a6dcc0" />
        <path d="M75 20Q55 4 30 10Q48 40 75 20" fill="#68bc9e" />
        <circle cx="52" cy="61" r="31" fill="url(#fruitGlow)" />
        <circle cx="93" cy="71" r="27" fill="url(#fruitGlow)" />
        <path d="M32 55Q35 43 47 42M78 64Q81 56 90 55" fill="none" stroke="white" opacity=".53" stroke-width="4" stroke-linecap="round" />
        <path d="M16 18l2 6 6 2-6 2-2 6-2-6-6-2 6-2zm111 27 2 6 6 2-6 2-2 6-2-6-6-2 6-2z" fill="#fff0b3" />
      </svg>
      <p class="mb-2 text-xs font-medium tracking-widest text-violet-100">限时活动 · 12.18 — 12.25</p>
      <h2 class="text-2xl font-bold">
        {{ data?.name || '琼酿换万金' }}
      </h2>
      <p class="mt-0.5 text-sm text-white/85">
        12 月 25 日起停止领种，当天仍可酿造和分享出售。时间按北京时间计算。
      </p>
    </div>

    <div class="space-y-4 p-4 sm:p-6" @input="editing = true" @change="editing = true">
      <div v-if="data?.policy" class="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-violet-500/10 p-4">
        <div class="min-w-0">
          <strong class="inline-flex items-center gap-2 text-sm"><span class="i-carbon-compass text-lg text-violet-500" /> {{ data.next }}</strong>
          <p class="mt-1 text-xs leading-relaxed opacity-75">
            {{ fieldLabel || (data.guide?.sow === false ? '酿造 → 出售' : '领种 → 空地播种 → 收获酿造 → 出售') }}
          </p>
        </div>
        <BaseButton v-if="managed" variant="secondary" :disabled="loading || busy" @click="disablePolicy">停止本期托管</BaseButton>
        <BaseButton v-else-if="!data.dailySeed.closed" variant="secondary" :disabled="loading || busy" @click="seedsOnly">仅自动领种</BaseButton>
        <div v-if="suggested" class="w-full border-t border-violet-500/15 pt-3 text-sm">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="font-semibold">{{ suggested.actions }}</span>
            <span class="rounded-full bg-violet-600/10 px-2.5 py-1 text-xs font-medium text-violet-800 dark:text-violet-200">不购买种子</span>
          </div>
          <div class="my-3 grid grid-cols-3 divide-x divide-violet-500/15 rounded-xl bg-white py-3 text-center text-xs dark:bg-gray-800">
            <div>本期上限<strong class="mt-1 block break-all text-sm tabular-nums">{{ suggested.policy.fruitLimit }} 个</strong></div>
            <div>最少留存<strong class="mt-1 block break-all text-sm tabular-nums">{{ suggested.policy.fruitReserve }} 个</strong></div>
            <div>酿造目标<strong class="mt-1 block text-sm">第 {{ suggested.policy.rounds }} 轮</strong></div>
          </div>
          <p class="text-xs leading-relaxed opacity-80">
            {{ data.policy.fruitLimit == null ? '按本期免费种子的基础产量估算上限。' : '沿用已保存的上限。' }}仅使用未锁定的黑布林，可在下方自定义。
          </p>
          <div class="mt-2 flex flex-wrap items-center justify-between gap-2">
            <label class="flex min-h-10 cursor-pointer items-center gap-2 text-xs">
              <input v-model="includeShare" type="checkbox" class="h-4 w-4 accent-violet-600" :disabled="loading || busy">
              自动上报分享并出售（1.5 倍）
            </label>
            <BaseButton class="w-full sm:w-auto" variant="primary" :disabled="loading || busy" @click="enableSuggested">启用推荐托管</BaseButton>
          </div>
        </div>
        <p v-if="managed && data.policy.brew && data.policy.fruitLimit != null" class="w-full text-xs leading-relaxed">
          已用 {{ data.fruitUsage?.used ?? '—' }} / {{ data.policy.fruitLimit }} 个 · 留存 {{ data.policy.fruitReserve ?? '—' }} 个 · 第 {{ data.policy.rounds ?? '—' }} 轮{{ data.policy.share ? '分享出售' : '保留报价' }}
        </p>
      </div>
      <div v-if="error" class="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700">{{ error }}</div>
      <div v-if="data?.dailySeed?.verifying" role="status" class="rounded-lg bg-amber-500/10 px-4 py-3 text-sm">正在自动核对今日发种记录，无需再次领取。</div>
      <div v-else-if="data?.pending" class="text-sm text-amber-600">上次操作仍在核对中，已禁止重复提交。请刷新查看进度。</div>
      <div v-if="data && !data.dailySeed.verifying && !data.dailySeed.closed && !data.dailySeed.known && !claimed" class="text-sm">暂未读到发种记录，请刷新。</div>
      <div v-if="notice" class="rounded-lg bg-emerald-50 px-4 py-3 text-sm text-emerald-700">{{ notice }}</div>

      <div class="flex flex-wrap items-center gap-2">
        <div class="mr-auto text-sm text-gray-600 dark:text-gray-300">
          每日种子 <span class="font-semibold">× {{ data?.dailySeed?.reward?.itemCount ?? 24 }}</span>
          <p v-if="data?.seedBalance != null" class="mt-1 text-xs">可用 {{ data.seedBalance }} 颗</p>
          <RouterLink v-if="data && !data.dailySeed.closed && data.guide?.sow && !busy && !loading" to="/shop?tab=mall&amp;zone=black-plum" class="mt-1 inline-flex min-h-10 items-center gap-1 text-sm font-medium text-violet-700 hover:underline dark:text-violet-300">
            查看限购礼包 <span class="i-carbon-arrow-up-right" aria-hidden="true" />
          </RouterLink>
        </div>
        <BaseButton :variant="claimed ? 'secondary' : 'primary'" :loading="busy" :disabled="busy || loading || !canClaim" @click="claimSeed">
          {{ data?.dailySeed?.closed ? '领种已结束' : claimed ? '今日已领取' : '领取今日黑布林种子' }}
        </BaseButton>
        <BaseButton variant="secondary" :loading="loading" :disabled="loading || busy" @click="refresh">
          刷新
        </BaseButton>
      </div>

      <details v-if="latestReceipt" class="group overflow-hidden rounded-xl border border-violet-400/20 bg-violet-400/5">
        <summary class="flex min-h-12 cursor-pointer list-none items-center gap-2.5 p-3">
          <span class="grid size-8 shrink-0 place-items-center rounded-full bg-emerald-500/12 text-emerald-600 dark:text-emerald-400">
            <span class="i-carbon-checkmark-filled text-lg" aria-hidden="true" />
          </span>
          <span class="min-w-0 flex-1">
            <span class="flex flex-wrap items-center gap-x-2 text-xs opacity-75">
              <span>{{ latestReceipt.kind }} · {{ latestReceipt.time }}</span>
              <span>最近记录 {{ receipts.length }}</span>
            </span>
            <span class="mt-1 flex flex-wrap items-center justify-between gap-x-2 break-all text-sm font-medium">
              <span>{{ latestReceipt.label }}</span>
              <span :class="latestReceipt.settled ? 'text-emerald-600 dark:text-emerald-400' : ''" class="tabular-nums">{{ latestReceipt.detail }}</span>
            </span>
          </span>
          <span aria-hidden="true" class="i-carbon-chevron-down shrink-0 transition-transform group-open:rotate-180" />
        </summary>
        <div class="border-t border-violet-400/15 px-3 pb-2">
          <div v-for="(row, index) of receipts.slice(1)" :key="row.at + '-' + index" class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-violet-400/10 py-2 text-sm">
            <div>
              <div class="text-xs tabular-nums opacity-70">{{ row.kind }} · {{ row.time }}</div>
              <div>{{ row.label }}</div>
            </div>
            <span class="break-all tabular-nums" :class="row.settled ? 'text-emerald-600 dark:text-emerald-400' : ''">{{ row.detail }}</span>
          </div>
          <p class="pt-2 text-xs leading-relaxed opacity-70">北京时间 · 最多保留 12 笔成功操作。补核显示确认时间。报价不计入余额，到账金额以分享出售记录为准。</p>
        </div>
      </details>
      <p v-if="editing && unseen" class="text-xs text-violet-600 dark:text-violet-300">托管有新记录，已保留正在编辑的设置。保存后显示最新结果。</p>

      <div class="plum-stats grid grid-cols-2 gap-2 text-sm text-gray-600 lg:grid-cols-4 dark:text-gray-300">
        <div>黑布林库存：<span class="font-semibold">{{ data?.balance ?? '—' }}</span></div>
        <div>金豆豆余额：<span class="font-semibold">{{ data?.rewardBalance ?? '—' }}</span></div>
        <div>当前轮次：<span class="font-semibold">{{ data?.currentRound ?? 0 }} / {{ data?.maxRounds ?? 3 }}</span></div>
        <div>底价：<span class="font-semibold">{{ data?.baseGold ?? 0 }}</span> ｜ 最高：<span class="font-semibold">{{ highestQuote }}</span></div>
      </div>

      <div v-if="data?.actions?.start?.enabled && (data.nextFruit || protectedCount || bonusCount)" class="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl bg-violet-50 px-4 py-3 text-sm text-violet-950 dark:bg-violet-950/40 dark:text-violet-100">
        <strong v-if="data.nextFruit" class="inline-flex items-center gap-1.5">
          <span class="i-carbon-batch-job text-base" aria-hidden="true" /> 托管下次投入 {{ data.nextFruit }} 个
        </strong>
        <span v-if="bonusCount">售价加成 {{ bonusCount }} 个 · 托管优先投入高倍率批次</span>
        <span v-if="protectedCount">特殊变异 {{ protectedCount }} 个 · 已排除在托管外</span>
      </div>

      <div v-if="data?.actions?.start?.enabled || data?.actions?.continue?.enabled || data?.actions?.settle?.enabled" class="flex flex-wrap gap-3">
        <BaseButton v-if="data?.actions?.start?.enabled && data.selection" variant="primary" :loading="busy" :disabled="busy || loading" @click="startSelected">
          投入 {{ data.selection.count }} 个 · 保留 {{ data.selection.left }} 个
        </BaseButton>
        <BaseButton v-if="data?.actions?.start?.enabled" :variant="data.selection || protectedCount ? 'secondary' : 'primary'" :loading="busy" :disabled="busy || loading" @click="startBrew">
          全部投入 · 开始酿造（{{ total }}）
        </BaseButton>
        <BaseButton v-if="data?.actions?.continue?.enabled" variant="primary" :loading="busy" :disabled="busy || loading || !data?.actions?.continue?.enabled" @click="continueBrew">
          继续酿造
        </BaseButton>
        <BaseButton v-if="data?.actions?.settle?.enabled" variant="primary" :loading="busy" :disabled="busy || loading || !data?.actions?.settle?.enabled" @click="settleBrew">
          分享出售（1.5 倍）
        </BaseButton>
      </div>

      <div v-if="data && !data.pending && ((!fieldLabel && Number(data.seedBalance) > 0) || (!fieldLabel && data.balance === '0' && !Number(data.baseGold)) || (data.guide && (!data.guide.sow || !data.guide.autoPlant || !data.guide.autoHarvest)))" class="flex items-start gap-2 rounded-xl bg-emerald-500/10 p-3 text-sm leading-relaxed">
        <span class="i-carbon-sprout mt-0.5 shrink-0 text-lg text-emerald-600" />
        <div>
          <p v-if="data.guide && !data.guide.sow">本期剩余时间不足以新种一茬，可继续酿造和出售。</p>
          <p v-else-if="data.guide && !data.guide.autoPlant">农场自动种植未开启，推荐方案不改变农场开关。</p>
          <p v-else-if="!fieldLabel && Number(data.seedBalance) > 0">黑布林基础生长时间 {{ (data.guide?.baseSeconds ?? 43200) / 3600 }} 小时，实际收获按地块进度安排。</p>
          <p v-else-if="!fieldLabel && data.balance === '0' && !Number(data.baseGold)">收获黑布林后可开始酿造。</p>
          <p v-if="data.guide && !data.guide.autoHarvest">农场自动收获未开启，成熟后需要手动收获。</p>
        </div>
      </div>

      <p v-if="!managed && suggested?.policy.plant && supply?.open && !supply.pending" class="text-xs leading-relaxed opacity-75">
        推荐托管只用已有和免费种子。开启每日领种与空地播种后，可另设缺种补给预算。
      </p>
      <div v-if="supply?.blocked || supply?.pending" role="status" class="rounded-xl bg-amber-500/10 p-3 text-sm">
        {{ supply.blocked ? '补给记录异常，购买已停止。' : '上笔补给没有匹配的回执，已停止下单。' }}
      </div>
      <div v-if="activePack" class="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-violet-500/10 px-4 py-3 text-sm">
        <div>
          <strong>缺种补给 · {{ activePack.name }}</strong>
          <p class="mt-1 text-xs opacity-80">
            本期已用 {{ activePack.spent }} / {{ supply.limit }} {{ activePack.name }} ·
            {{ activePack.spent >= supply.limit ? '已到上限' : supply.purchasedToday ? '今日已购' : canSupply ? '每次巡田按需检查' : '已暂停' }}
          </p>
        </div>
        <BaseButton variant="secondary" :disabled="busy || loading" @click="stopSupply">关闭补给</BaseButton>
      </div>
      <details v-if="canSupply" class="rounded-xl border border-violet-200/70 px-3 dark:border-violet-900">
        <summary class="flex min-h-12 cursor-pointer items-center justify-between gap-2 text-sm font-semibold">
          <span class="flex items-center gap-2"><span class="i-carbon-wallet text-lg text-violet-500" />缺种补给</span>
          <span class="flex items-center gap-2 text-xs font-normal opacity-80">{{ activePack ? '调整预算' : '默认关闭' }}<span class="i-carbon-chevron-down" /></span>
        </summary>
        <fieldset :disabled="busy || loading" class="space-y-3 pb-3 text-sm">
          <p class="text-xs leading-relaxed opacity-80">每日免费种子已领、背包无种且有空地时才购买。每天最多 1 份，每份 12 粒。余额不足即停，不换币种。</p>
          <div class="grid grid-cols-2 gap-2" role="group" aria-label="补给币种">
            <button v-for="p in packs" :key="p.currencyId" type="button" :disabled="p.spent >= p.max"
              :aria-pressed="supplyCurrency === p.currencyId" :aria-label="'选择' + p.name" class="rounded-xl border p-3 text-left disabled:opacity-50"
              :class="supplyCurrency === p.currencyId ? 'border-violet-500 bg-violet-500/10' : 'border-gray-200 hover:border-violet-400 dark:border-gray-700'"
              @click="selectPack(p)">
              <span class="flex items-center justify-between font-semibold">60 {{ p.name }} <span v-if="supplyCurrency === p.currencyId" class="i-carbon-checkmark-filled text-violet-500" /></span>
              <span class="mt-1 block text-xs opacity-75">本期已用 {{ p.spent }}</span>
            </button>
          </div>
          <div v-if="pickedPack && limits.length" class="grid items-center gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
            <label class="flex flex-wrap items-center justify-between gap-2">本期累计上限
              <select v-model.number="supplyLimit" aria-label="补给累计上限" class="min-h-11 rounded-lg border border-gray-200 bg-white px-2 dark:border-gray-700 dark:bg-gray-800">
                <option v-for="value in limits" :key="value" :value="value">{{ value }} {{ pickedPack.name }} · 还可购 {{ (value - pickedPack.spent) / 60 }} 份</option>
              </select>
            </label>
            <BaseButton :disabled="busy || loading || !changedSupply" @click="saveSupply">确认补给预算</BaseButton>
          </div>
        </fieldset>
      </details>

      <details v-if="period" class="rounded-xl border border-violet-200/70 px-3 dark:border-violet-900">
        <summary class="flex min-h-12 cursor-pointer items-center justify-between gap-2 text-sm font-semibold">
          <span class="flex items-center gap-2"><span class="i-carbon-calendar text-lg text-violet-500" />本期时间</span>
          <span class="flex items-center gap-2 text-xs font-normal opacity-80">北京时间<span class="i-carbon-chevron-down" /></span>
        </summary>
        <div class="space-y-3 pb-3">
          <dl class="plum-times grid gap-2 text-sm sm:grid-cols-3">
            <div><dt>停止发种</dt><dd>{{ period.seeds }}</dd></div>
            <div><dt>最晚自动播种</dt><dd>{{ period.lastSow }}</dd></div>
            <div><dt>最后酿造时间</dt><dd>{{ period.end }}</dd></div>
          </dl>
          <p class="text-xs leading-relaxed opacity-80">
            按基础生长 {{ period.hours }} 小时并预留 5 分钟计算播种时间。活动结束时仍在酿造的金豆豆由游戏通过邮件补发，可在「游戏更新与邮箱」查看收件状态。
          </p>
        </div>
      </details>

      <details v-if="data?.policy" class="auto-surface plum-automation">
        <summary class="auto-row min-h-14 cursor-pointer px-3 py-2">
          <span class="auto-title min-w-0 flex-1">
            <span class="auto-icon"><span class="i-carbon-settings-adjust" aria-hidden="true" /></span>
            自定义托管与轮次
          </span>
          <span v-if="policyDirty" class="auto-pending">未保存</span>
          <span v-else class="auto-caption">{{ selectedSteps ? `已启用 ${selectedSteps}/4` : '已关闭' }}</span>
          <span class="plum-chevron i-carbon-chevron-down" aria-hidden="true" />
        </summary>
        <fieldset class="auto-stack m-0 min-w-0 border-0 p-3 text-sm" :disabled="loading || busy">
          <legend class="sr-only">本期托管</legend>
          <div class="auto-columns">
            <div class="auto-block">
              <h4 class="auto-title mb-2">
                <span class="i-carbon-sprout" aria-hidden="true" />
                领种与播种
              </h4>
              <BaseSwitch v-model="settings.claim" label="每日领取黑布林种子" :disabled="data.dailySeed.closed" />
              <BaseSwitch v-model="settings.plant" label="自动巡田时优先在空地播种黑布林" />
              <p class="auto-muted mt-2">
                播种与收获沿用农场开关，四格作物、限种地块和牧草优先。
              </p>
            </div>
            <div class="auto-block">
              <h4 class="auto-title mb-2">
                <span class="i-carbon-task-complete" aria-hidden="true" />
                酿造与出售
              </h4>
              <BaseSwitch v-model="settings.brew" label="按授权数量自动投入黑布林并继续酿造" />
              <BaseSwitch v-model="settings.share" label="达到目标或酿造结束后，自动上报分享并出售" />
              <p class="auto-muted mt-2">
                关闭分享出售后保留报价，供手动处理。
              </p>
            </div>
          </div>
          <div class="auto-block space-y-3">
            <div class="auto-row">
              <h4 class="auto-title">
                用量与轮次
              </h4>
              <p class="auto-muted tabular-nums">
                本期自动已用 {{ data.fruitUsage?.used ?? '未知' }} 个<span v-if="data.fruitUsage?.pending !== 0"> · 待核 {{ data.fruitUsage?.pending ?? '未知' }} 个</span>
              </p>
            </div>
            <div class="plum-limits" @input="settingsError = ''">
              <label>本期累计投入上限
                <input v-model="settings.fruitLimit" type="text" inputmode="numeric" autocomplete="off" placeholder="填写数量" class="border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800">
              </label>
              <label>最少留存
                <input v-model="settings.fruitReserve" type="text" inputmode="numeric" autocomplete="off" placeholder="填写数量" class="border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800">
              </label>
              <label>目标轮次
                <select v-model.number="settings.rounds" class="border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800">
                  <option v-for="n in 3" :key="n" :value="n">第 {{ n }} 轮</option>
                </select>
              </label>
            </div>
          </div>
          <p v-if="settingsError" role="alert" class="text-sm text-red-700 dark:text-red-300">{{ settingsError }}</p>
          <p v-if="data.policy.brew && (data.policy.fruitLimit == null || data.policy.fruitReserve == null)" class="text-amber-600">
            自动投入已暂停。填写并保存本期上限和最少留存后可恢复，已开始的酿造仍按授权继续。
          </p>
          <p v-if="activePack" class="text-xs leading-relaxed text-violet-700 dark:text-violet-300">
            已授权使用{{ activePack.name }}补种。停止每日领种或空地播种会一并关闭补给。
          </p>
          <p v-else class="text-xs leading-relaxed opacity-75">只有单独授权缺种补给后，巡田才会购买黑布林种子。</p>
          <div class="auto-savebar">
            <span v-if="policyDirty" role="status" class="auto-pending">未保存</span>
            <button v-if="policyDirty" type="button" class="auto-button" @click="restoreSettings">
              还原
            </button>
            <BaseButton
              v-if="!data.pending && !data.policy.brew && !data.policy.share && !settings.brew && !settings.share && (data.policy.fruitLimit != null || data.policy.fruitReserve != null)"
              variant="secondary" :disabled="busy || loading" @click="clearLimits"
            >
              清除用量设置
            </BaseButton>
            <BaseButton variant="primary" :loading="busy" :disabled="loading || busy" @click="savePolicy">
              保存托管设置
            </BaseButton>
          </div>
          <p v-if="data.lastResult && !receipts.length">最近一次成功操作 · {{ data.lastResult.message }}</p>
        </fieldset>
      </details>

      <div v-if="data?.quote" class="text-sm text-gray-500">
        第 {{ data.quote.round }} 轮报价：{{ data.quote.totalGold }} 金豆豆<span v-if="data.quote.doubled">（暴击）</span>
      </div>
    </div>
  </section>
</template>

<style scoped>
.plum-automation {
  border: 1px solid var(--surface-border);
  border-radius: 1rem;
  background: var(--auto-tint);
}
.plum-automation summary .auto-title {
  flex-wrap: nowrap;
}
@media (max-width: 22rem) {
  .plum-automation summary .auto-icon {
    display: none;
  }
}
.plum-automation[open] .plum-chevron {
  transform: rotate(180deg);
}
.plum-automation summary::-webkit-details-marker {
  display: none;
}
.plum-automation :deep(.control-switch) {
  justify-content: space-between;
  width: 100%;
  min-height: 3rem;
  padding-block: 0.4rem;
  flex-direction: row-reverse;
}
.plum-automation :deep(.control-switch + .control-switch) {
  border-top: 1px solid var(--surface-border);
}
.plum-heading {
  background: radial-gradient(ellipse at 90% 0%, rgb(246 166 196 / 45%), transparent 52%),
    linear-gradient(120deg, #473169, #713c84 64%, #8a496a);
}
.plum-stats > div { padding: .85rem; border: 1px solid rgb(148 163 184 / 22%); border-radius: .9rem; overflow-wrap: anywhere; }
.plum-stats span { font-size: 1rem; font-variant-numeric: tabular-nums; }
#qingmei input[type="checkbox"] { width: 1.1rem; height: 1.1rem; flex-shrink: 0; accent-color: #7c3aed; }
.plum-times > div { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .25rem .75rem; padding: .65rem .8rem; border-radius: .75rem; background: rgb(139 92 246 / 7%); }
.plum-times dt { font-size: .75rem; opacity: .8; }
.plum-times dd { font-weight: 600; font-variant-numeric: tabular-nums; }
.plum-limits { display: grid; gap: .75rem; grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr)); }
.plum-limits label { display: grid; min-width: 0; gap: .4rem; font-size: .8rem; font-weight: 500; }
.plum-limits input, .plum-limits select {
  width: 100%;
  min-width: 0;
  min-height: 2.75rem;
  padding: .55rem .75rem;
  border-width: 1px;
  border-radius: .6rem;
  font-size: 1rem;
  font-variant-numeric: tabular-nums;
}
.plum-limits :is(input, select):focus-visible { outline: 2px solid #8b5cf6; outline-offset: 2px; }
</style>
