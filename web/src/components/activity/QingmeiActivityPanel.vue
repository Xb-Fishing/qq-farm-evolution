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
  <section id="qingmei" class="overflow-hidden rounded-lg bg-white shadow-sm dark:bg-gray-800">
    <div class="from-violet-600 to-fuchsia-500 bg-gradient-to-r px-5 py-4 text-white">
      <h2 class="text-lg font-bold">
        {{ data?.name || '琼酿换万金' }}
      </h2>
      <p class="mt-0.5 text-sm text-white/85">
        12 月 25 日起停止领种，当天仍可酿造和分享出售。时间按北京时间计算。
      </p>
    </div>

    <div class="space-y-4 p-5">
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

      <div class="grid gap-2 text-sm text-gray-600 sm:grid-cols-2 dark:text-gray-300">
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

      <div v-if="data?.quote" class="text-sm text-gray-500">
        第 {{ data.quote.round }} 轮报价：{{ data.quote.totalGold }} 金豆豆<span v-if="data.quote.doubled">（暴击）</span>
      </div>
    </div>
  </section>
</template>
