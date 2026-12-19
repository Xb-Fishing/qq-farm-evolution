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
const settings = ref({ revision: 0, claim: false, plant: false, brew: false, share: false, rounds: 3 })
watch(data, (state) => {
  settings.value = state?.policy ? { ...state.policy } : { revision: 0, claim: false, plant: false, brew: false, share: false, rounds: 3 }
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
  try {
    const response = await api.post(`/api/activity/qingmei${path}`, { ...body, confirm: true, stamp: data.value.stamp }, {
      ...panelTransport(props.accountId, () => alive && turn === generation),
      timeout: 60000,
    })
    if (turn !== generation || !alive) return
    if (response.data?.ok !== true)
      throw new Error(response.data?.error || '操作失败')
    notice.value = response.data?.data?.message || label
    data.value = response.data.data?.snapshot ?? await load()
  }
  catch (cause: any) {
    if (turn !== generation || !alive) return
    data.value = null
    error.value = cause?.response?.data?.error || cause?.message || '操作失败'
  }
  finally { if (turn === generation) busy.value = false }
}

function managedPolicy() {
  if (!data.value?.policy || loading.value || busy.value) return
  if (!window.confirm('本账号本期将每日领种，在已启用的农场巡查中优先用空地播种黑布林，投入全部未锁定果实，酿造至最后一轮并向游戏上报分享出售。不会购买种子。确认开启？')) return
  const policy = { revision: data.value.policy.revision, claim: !data.value.dailySeed.closed, plant: true, brew: true, share: true, rounds: 3 }
  void act('/policy', { policy, plant: true, useStock: true, share: true }, '已开启本期托管')
}
function disablePolicy() {
  if (!data.value?.policy) return
  const policy = { ...data.value.policy, claim: false, plant: false, brew: false, share: false }
  void act('/policy', { policy }, '已停止本期托管')
}
function savePolicy() {
  if (!data.value?.policy) return
  const policy = { ...settings.value }
  const plant = policy.plant && !data.value.policy.plant
  if (plant && !window.confirm('允许已启用的自动巡田优先在空地播种已有黑布林种子？')) return
  const useStock = policy.brew && !data.value.policy.brew
  const share = policy.share && !data.value.policy.share
  if (useStock && !window.confirm('允许本期托管自动投入全部未锁定黑布林，并继续酿造至所选轮次？')) return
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
    <div class="plum-heading px-5 py-6 text-white sm:px-7">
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
        <BaseButton v-else variant="primary" :disabled="loading || busy" @click="managedPolicy">一键托管全程</BaseButton>
      </div>
      <div v-if="error" class="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700">{{ error }}</div>
      <div v-if="data?.pending" class="text-sm text-amber-600">上次操作仍在核对中，已禁止重复提交。请刷新查看进度。</div>
      <div v-if="data && !data.dailySeed.closed && !data.dailySeed.known && !claimed" class="text-sm">暂未读到发种记录，请刷新。</div>
      <div v-if="notice" class="rounded-lg bg-emerald-50 px-4 py-3 text-sm text-emerald-700">{{ notice }}</div>

      <div class="flex flex-wrap items-center gap-4">
        <div class="text-sm text-gray-600 dark:text-gray-300">
          今日黑布林种子：<span class="font-semibold">× {{ data?.dailySeed?.reward?.itemCount ?? 24 }}</span>
          <span v-if="claimed" class="ml-2 text-emerald-600">已领取</span>
        </div>
        <BaseButton variant="primary" :loading="busy" :disabled="busy || loading || !data?.actions?.claimSeed?.enabled" @click="claimSeed">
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

      <div class="flex flex-wrap gap-3">
        <BaseButton variant="primary" :loading="busy" :disabled="busy || loading || !data?.actions?.start?.enabled" @click="startBrew">
          全部投入 · 开始酿造（{{ total }}）
        </BaseButton>
        <BaseButton variant="primary" :loading="busy" :disabled="busy || loading || !data?.actions?.continue?.enabled" @click="continueBrew">
          继续酿造
        </BaseButton>
        <BaseButton variant="primary" :loading="busy" :disabled="busy || loading || !data?.actions?.settle?.enabled" @click="settleBrew">
          分享出售（1.5 倍）
        </BaseButton>
      </div>

      <details v-if="data?.policy">
        <summary class="flex min-h-11 cursor-pointer items-center justify-between text-sm font-semibold">自定义托管与轮次 <span class="i-carbon-chevron-down" /></summary>
        <fieldset class="grid gap-3 rounded-lg border border-violet-200 p-4 text-sm dark:border-violet-900" :disabled="loading || busy">
        <legend class="px-2 font-semibold">本期托管</legend>
        <label class="flex min-h-10 items-center gap-2"><input v-model="settings.plant" type="checkbox"> 自动巡田时优先在空地播种黑布林</label>
        <label class="flex min-h-10 items-center gap-2"><input v-model="settings.claim" type="checkbox" :disabled="data.dailySeed.closed"> 每日领取黑布林种子</label>
        <label class="flex min-h-10 items-center gap-2"><input v-model="settings.brew" type="checkbox"> 投入全部未锁定黑布林并继续酿造</label>
        <label class="flex min-h-10 items-center gap-2"><input v-model="settings.share" type="checkbox"> 达到目标或酿造结束后，自动上报分享并出售</label>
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
