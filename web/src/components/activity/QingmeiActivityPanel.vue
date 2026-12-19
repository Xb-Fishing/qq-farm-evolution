<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import api from '@/api'
import BaseButton from '@/components/ui/BaseButton.vue'
import { panelTransport } from '@/composables/useGamePanel'

const props = defineProps<{ accountId: string }>()

const data = ref<any>(null)
const loading = ref(false)
const busy = ref(false)
const error = ref('')
const notice = ref('')
const defaults = { revision: 0, claim: false, plant: false, brew: false, share: false, rounds: 3 }
const settings = ref({ ...defaults, fruitLimit: '', fruitReserve: '' })
watch(data, (state) => {
  const policy = state?.policy
  settings.value = { ...defaults, ...policy, rounds: policy?.rounds ?? defaults.rounds,
    fruitLimit: String(policy?.fruitLimit ?? ''), fruitReserve: String(policy?.fruitReserve ?? '') }
}, { flush: 'sync' })
let generation = 0
let alive = true

const claimed = computed(() => !!data.value?.dailySeed?.claimed)
const ingredients = computed<any[]>(() => Array.isArray(data.value?.ingredients) ? data.value.ingredients : [])
const total = computed(() => ingredients.value.reduce((sum: number, item: any) => sum + Number(item?.count || 0), 0))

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

async function load(): Promise<any> {
  const turn = generation
  const response = await api.get('/api/activity/qingmei', {
    headers: { 'x-account-id': props.accountId },
    timeout: 30000,
  })
  if (turn !== generation || !alive)
    return null
  if (response.data?.ok !== true)
    throw new Error(response.data?.error || '读取琼酿换万金失败')
  return response.data.data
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
    data.value = snapshot
  }
  catch (cause: any) {
    if (turn !== generation || !alive) return
    data.value = null
    const detail = cause?.response?.data?.error || cause?.message
    error.value = confirmed ? '状态刷新失败，请刷新。' : detail || '操作失败'
  }
  finally { if (turn === generation) busy.value = false }
}

function disablePolicy() {
  if (!data.value?.policy) return
  const policy = { revision: data.value.policy.revision, claim: false, plant: false, brew: false, share: false }
  void act('/policy', { policy }, '已停止本期托管')
}
function savePolicy() {
  if (!data.value?.policy) return
  const old = data.value.policy
  const { fruitLimit, fruitReserve, ...options } = settings.value
  const fields = { fruitLimit, fruitReserve }
  const amounts: { fruitLimit?: number, fruitReserve?: number } = {}
  for (const field of ['fruitLimit', 'fruitReserve'] as const) {
    const raw = fields[field]
    if (raw === '' && old[field] == null) continue
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
      error.value = '黑布林上限和留存须为非负整数'
      return
    }
    amounts[field] = Number(raw)
  }
  const policy = { ...options, ...amounts }
  if (policy.brew && !old.brew && (policy.fruitLimit == null || policy.fruitReserve == null)) {
    error.value = '开启自动酿造须填写本期上限和最少留存'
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
function claimSeed() { void act('/daily-seed/claim', {}, '已领取今日黑布林种子') }
function startBrew() {
  if (total.value <= 0 || !window.confirm(`投入全部 ${total.value} 个黑布林开始酿造？`)) return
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

    <div class="space-y-4 p-4 sm:p-6">
      <div v-if="data?.policy" class="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-violet-500/10 p-4">
        <div class="min-w-0">
          <strong class="inline-flex items-center gap-2 text-sm"><span class="i-carbon-compass text-lg text-violet-500" /> {{ data.next }}</strong>
          <p class="mt-1 text-xs leading-relaxed opacity-75">领种 → 空地播种 → 收获酿造 → 分享出售</p>
        </div>
        <BaseButton v-if="data.policy.claim || data.policy.plant || data.policy.brew || data.policy.share" variant="secondary" :disabled="loading || busy" @click="disablePolicy">停止本期托管</BaseButton>
      </div>
      <div v-if="error" class="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700">{{ error }}</div>
      <div v-if="data?.pending" class="text-sm text-amber-600">上次操作仍在核对中，已禁止重复提交。请刷新查看进度。</div>
      <div v-if="data && !data.dailySeed.closed && !data.dailySeed.known && !claimed" class="text-sm">暂未读到发种记录，请刷新。</div>
      <div v-if="notice" class="rounded-lg bg-emerald-50 px-4 py-3 text-sm text-emerald-700">{{ notice }}</div>

      <div class="flex flex-wrap items-center gap-2">
        <div class="mr-auto text-sm text-gray-600 dark:text-gray-300">
          每日种子 <span class="font-semibold">× {{ data?.dailySeed?.reward?.itemCount ?? 24 }}</span>
          <p v-if="data?.seedBalance != null" class="mt-1 text-xs">可用 {{ data.seedBalance }} 颗</p>
        </div>
        <BaseButton :variant="claimed ? 'secondary' : 'primary'" :loading="busy" :disabled="busy || loading || !data?.actions?.claimSeed?.enabled" @click="claimSeed">
          {{ data?.dailySeed?.closed ? '领种已结束' : claimed ? '今日已领取' : '领取今日黑布林种子' }}
        </BaseButton>
        <BaseButton variant="secondary" :loading="loading" :disabled="loading || busy" @click="refresh">
          刷新
        </BaseButton>
      </div>

      <div class="plum-stats grid grid-cols-2 gap-2 text-sm text-gray-600 lg:grid-cols-4 dark:text-gray-300">
        <div>黑布林库存：<span class="font-semibold">{{ data?.balance ?? '—' }}</span></div>
        <div>金豆豆余额：<span class="font-semibold">{{ data?.rewardBalance ?? '—' }}</span></div>
        <div>当前轮次：<span class="font-semibold">{{ data?.currentRound ?? 0 }} / {{ data?.maxRounds ?? 3 }}</span></div>
        <div>底价：<span class="font-semibold">{{ data?.baseGold ?? 0 }}</span> ｜ 最高：<span class="font-semibold">{{ data?.quoteTotals?.[data.quoteTotals.length - 1] ?? 0 }}</span></div>
      </div>

      <div v-if="data?.actions?.start?.enabled || data?.actions?.continue?.enabled || data?.actions?.settle?.enabled" class="flex flex-wrap gap-3">
        <BaseButton v-if="data?.actions?.start?.enabled" variant="primary" :loading="busy" :disabled="busy || loading || !data?.actions?.start?.enabled" @click="startBrew">
          全部投入 · 开始酿造（{{ total }}）
        </BaseButton>
        <BaseButton v-if="data?.actions?.continue?.enabled" variant="primary" :loading="busy" :disabled="busy || loading || !data?.actions?.continue?.enabled" @click="continueBrew">
          继续酿造
        </BaseButton>
        <BaseButton v-if="data?.actions?.settle?.enabled" variant="primary" :loading="busy" :disabled="busy || loading || !data?.actions?.settle?.enabled" @click="settleBrew">
          分享出售（1.5 倍）
        </BaseButton>
      </div>

      <p v-else-if="data?.balance === '0' && !data.pending && !Number(data.baseGold)" class="flex items-start gap-2 rounded-xl bg-emerald-500/10 p-3 text-sm leading-relaxed">
        <span class="i-carbon-sprout mt-0.5 shrink-0 text-lg text-emerald-600" />
        {{ Number(data.seedBalance) > 0 ? '黑布林生长需要 12 小时。' + (data.policy?.plant ? '巡田时自动安排可用空地。' : '开启优先播种后，巡田会自动安排空地。') : '收获黑布林后，可在这里开始酿造。' }}
      </p>

      <details v-if="data?.policy">
        <summary class="flex min-h-11 cursor-pointer items-center justify-between text-sm font-semibold">自定义托管与轮次 <span class="i-carbon-chevron-down" /></summary>
        <fieldset class="grid gap-3 rounded-lg border border-violet-200 p-4 text-sm dark:border-violet-900" :disabled="loading || busy">
        <legend class="px-2 font-semibold">本期托管</legend>
        <label class="flex min-h-10 items-center gap-2"><input v-model="settings.plant" type="checkbox"> 自动巡田时优先在空地播种黑布林</label>
        <label class="flex min-h-10 items-center gap-2"><input v-model="settings.claim" type="checkbox" :disabled="data.dailySeed.closed"> 每日领取黑布林种子</label>
        <label class="flex min-h-10 items-center gap-2"><input v-model="settings.brew" type="checkbox"> 按授权数量自动投入黑布林并继续酿造</label>
        <label class="flex min-h-10 items-center gap-2"><input v-model="settings.share" type="checkbox"> 达到目标或酿造结束后，自动上报分享并出售</label>
        <label class="flex flex-wrap items-center gap-2">本期累计投入上限
          <input v-model="settings.fruitLimit" type="text" inputmode="numeric" class="w-28 rounded border bg-transparent p-2">
        </label>
        <label class="flex flex-wrap items-center gap-2">最少留存
          <input v-model="settings.fruitReserve" type="text" inputmode="numeric" class="w-28 rounded border bg-transparent p-2">
        </label>
        <p>本期自动已用 {{ data.fruitUsage?.used ?? '未知' }} 个 · 待核 {{ data.fruitUsage?.pending ?? '未知' }} 个</p>
        <p v-if="data.policy.brew && (data.policy.fruitLimit == null || data.policy.fruitReserve == null)" class="text-amber-600">
          自动投入已暂停。填写并保存本期上限和最少留存后可恢复，已开始的酿造仍按授权继续。
        </p>
        <label class="flex flex-wrap items-center gap-2">目标轮次
          <select v-model.number="settings.rounds" class="rounded border bg-transparent p-2">
            <option v-for="n in 3" :key="n" :value="n">第 {{ n }} 轮</option>
          </select>
        </label>
        <p class="text-xs text-gray-500">播种与收获沿用农场自动化开关，保留四格作物、限种地块和牧草优先级。关闭分享出售后会保留报价，等你手动处理。托管不会购买种子。</p>
        <div class="flex flex-wrap items-center gap-3">
          <BaseButton variant="primary" :loading="busy" :disabled="loading || busy" @click="savePolicy">保存托管设置</BaseButton>
          <span>{{ data.policy.claim || data.policy.plant || data.policy.brew || data.policy.share ? '已启用' : '已关闭' }}</span>
        </div>
        <p v-if="data.lastResult">最近一次成功操作 · {{ data.lastResult.message }}</p>
        </fieldset>
      </details>

      <div v-if="data?.quote" class="text-sm text-gray-500">
        第 {{ data.quote.round }} 轮报价：{{ data.quote.totalGold }} 金豆豆<span v-if="data.quote.doubled">（暴击）</span>
      </div>
    </div>
  </section>
</template>

<style scoped>
.plum-heading {
  background: radial-gradient(ellipse at 90% 0%, rgb(246 166 196 / 45%), transparent 52%),
    linear-gradient(120deg, #473169, #713c84 64%, #8a496a);
}
.plum-stats > div { padding: .85rem; border: 1px solid rgb(148 163 184 / 22%); border-radius: .9rem; overflow-wrap: anywhere; }
.plum-stats span { font-size: 1rem; font-variant-numeric: tabular-nums; }
#qingmei input { width: 1.1rem; height: 1.1rem; flex-shrink: 0; accent-color: #7c3aed; }
</style>
