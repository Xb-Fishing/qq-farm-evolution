<script setup lang="ts">
import { useIntervalFn } from '@vueuse/core'
import { computed, ref } from 'vue'
import { useStatusStore } from '@/stores/status'
import { formatDuration } from '@/utils/duration'

const props = defineProps<{ ranch?: boolean }>()
const store = useStatusStore()
const now = ref(Date.now())
useIntervalFn(() => {
  now.value = Date.now()
}, 1000)
const status = computed(() => store.currentStatusReady ? store.status : null)
const checks = computed(() => props.ranch ? status.value?.ranchNextChecks : status.value?.nextChecks)
const helpExpCapped = computed(() => checks.value?.helpExpCapped === true)
function remaining(seconds: number) {
  const elapsed = Math.max(0, Math.floor((now.value - store.statusReceivedAt) / 1000))
  return Math.max(0, Number(seconds || 0) - elapsed)
}
function countdown(seconds: number, enabled: boolean | undefined, steal = false) {
  if (status.value && !status.value.connection?.connected)
    return '账号未登录'
  if (!checks.value)
    return '--:--:--'
  if (enabled === false)
    return '已关闭'
  if (steal && checks.value.stealScheduled === false)
    return '等待调度'
  const left = remaining(seconds)
  if (steal && checks.value.stealPending) {
    if (props.ranch)
      return left ? `采摘重试 ${formatDuration(left)}` : '正在检查货架...'
    return left ? `抢收重试 ${formatDuration(left)}` : '正在抢收...'
  }
  return left ? formatDuration(left) : '检查中...'
}
const nextHarvest = computed(() => {
  const seconds = checks.value?.harvestRemainSec
  if (!status.value?.connection?.connected || seconds == null || !Number.isFinite(seconds))
    return ''
  const left = remaining(seconds)
  return left ? formatDuration(left) : '已到收获时间'
})
const nextFarmCheck = computed(() => countdown(checks.value?.farmRemainSec, checks.value?.farmEnabled))
const nextHelpCheck = computed(() => countdown(checks.value?.helpRemainSec, checks.value?.helpEnabled))
const nextStealCheck = computed(() => {
  const c = checks.value
  const next = c?.stealPending ? c.stealRetryRemainSec : c?.stealKnownRemainSec || c?.stealRemainSec
  return countdown(next, c?.stealEnabled, true)
})
const nextStealKnown = computed(() => {
  const c = checks.value
  if (!c || !status.value.connection?.connected || c.stealEnabled === false)
    return ''
  const partial = c.stealTimePartial || (!props.ranch && String(status.value.status?.platform).toLowerCase() === 'wx')
  if (!partial)
    return ''
  return c.stealKnownRemainSec || c.stealPending ? '部分好友成熟时刻不可见' : '部分好友成熟时刻不可见 · 下次探访倒计时'
})
</script>

<template>
  <div class="ui-card flex flex-col rounded-lg p-5">
    <h3 class="mb-4 flex items-center gap-2 text-lg font-medium">
      <div class="i-carbon-hourglass" />
      <span>下次检查倒计时</span>
    </h3>
    <div v-if="nextHarvest" class="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-emerald-50 px-3 py-2.5 text-emerald-800 dark:bg-emerald-500/10 dark:text-emerald-300">
      <span class="flex items-center gap-2 text-sm font-medium">
        <span class="i-carbon-crop-growth text-lg" />最近收获
      </span>
      <strong class="text-lg tabular-nums">{{ nextHarvest }}</strong>
    </div>
    <div class="flex flex-col justify-center gap-4">
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-2 text-gray-700 dark:text-gray-300">
          <div class="text-lg text-green-500" :class="ranch ? 'i-fas-horse' : 'i-carbon-sprout'" />
          <span>{{ ranch ? '牧场' : '农场' }}</span>
        </div>
        <div class="text-lg font-bold font-mono">
          {{ nextFarmCheck }}
        </div>
      </div>
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-2 text-gray-700 dark:text-gray-300">
          <div class="i-carbon-user-multiple text-lg text-blue-500" />
          <span>帮助</span>
          <span
            v-if="helpExpCapped"
            class="rounded bg-amber-100 px-1.5 py-0.5 text-xs text-amber-700 dark:bg-amber-900/30 dark:text-amber-300"
            title="今日农场帮助经验已达上限，北京时间 0 点恢复。牧场好友清理照常。"
          >经验上限</span>
        </div>
        <div class="text-lg font-bold font-mono" :class="helpExpCapped ? 'text-amber-500' : ''">
          {{ nextHelpCheck }}
        </div>
      </div>
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-2 text-gray-700 dark:text-gray-300">
          <div class="i-carbon-run text-lg text-orange-500" />
          <span>{{ ranch ? '偷产物' : '偷菜' }}</span>
        </div>
        <div class="flex flex-col items-end">
          <div class="text-lg font-bold font-mono">
            {{ nextStealCheck }}
          </div>
          <div
            v-if="nextStealKnown"
            class="max-w-36 text-right text-[11px] text-gray-400"
            :title="ranch ? '根据好友动物生产和货架的最近一次观察安排复查' : '根据好友农田的最近一次观察安排检查'"
          >
            {{ nextStealKnown }}
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
