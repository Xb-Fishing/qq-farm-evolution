<script setup lang="ts">
import { computed } from 'vue'

interface DailyEarnings {
  day: string
  amounts: Record<string, string>
  revision: number
}
interface RanchSnapshot {
  level?: number
  exp?: string
  currentExp?: string | null
  neededExp?: string | null
  currencies?: { id: string, total: string | null }[]
  dailyEarnings?: DailyEarnings
}
const props = defineProps<{ snapshot?: RanchSnapshot | null, liveEarnings?: DailyEarnings | null }>()
const daily = computed(() => {
  const saved = props.snapshot?.dailyEarnings
  const live = props.liveEarnings
  if (!saved || !live)
    return saved ?? live
  if (saved.day !== live.day)
    return saved.day > live.day ? saved : live
  return saved.revision >= live.revision ? saved : live
})
const balances = [{ id: '1007', name: '金券' }, { id: '1008', name: '松果' }]
const tracked = [{ id: '1001', name: '金币' }, { id: '1005', name: '金豆' }, ...balances, { id: '7002', name: '便便' }]
const progress = computed(() => {
  const state = props.snapshot
  if (!state?.level || state.currentExp == null || state.neededExp == null || Number(state.neededExp) <= 0)
    return null
  return { current: state.currentExp, needed: state.neededExp }
})
</script>

<template>
  <section aria-label="牧场统计" class="rounded-xl bg-white p-4 shadow-sm dark:bg-gray-800">
    <dl class="grid grid-cols-2 gap-x-5 gap-y-3 md:grid-cols-4">
      <div class="col-span-2">
        <dt class="text-xs text-gray-500 dark:text-gray-400">牧场经验</dt>
        <dd v-if="progress" class="mt-1">
          <strong class="tabular-nums">{{ progress.current }} / {{ progress.needed }}</strong>
          <progress aria-label="升到下一级的牧场经验" class="block h-1.5 w-full max-w-sm accent-emerald-600" :value="Number(progress.current)" :max="Number(progress.needed)" />
        </dd>
        <dd v-else-if="snapshot?.level && snapshot.neededExp === null && snapshot.exp != null" class="mt-1">
          已达最高等级 · 累计经验 {{ snapshot.exp }}
        </dd>
        <dd v-else>—</dd>
      </div>
      <div v-for="item in balances" :key="item.id">
        <dt class="text-xs text-gray-500 dark:text-gray-400">{{ item.name }}余额</dt>
        <dd class="mt-1 font-semibold tabular-nums">{{ snapshot?.currencies?.find(row => row.id === item.id)?.total ?? '—' }}</dd>
      </div>
    </dl>
    <div class="mt-4 flex flex-wrap items-baseline gap-x-3 border-t border-gray-100 pt-3 dark:border-gray-700">
      <h2 class="text-sm font-semibold">牧场今日所得</h2>
      <span v-if="daily" class="text-xs text-gray-500 dark:text-gray-400">{{ daily.day }} · 北京时间 · 已确认收益</span>
    </div>
    <dl class="mt-2 grid grid-cols-3 gap-2 sm:grid-cols-5">
      <div v-for="item in tracked" :key="item.id">
        <dt class="text-xs text-gray-500 dark:text-gray-400">{{ item.name }}</dt>
        <dd class="font-semibold tabular-nums">{{ daily?.amounts[item.id] ?? '—' }}</dd>
      </div>
    </dl>
  </section>
</template>
