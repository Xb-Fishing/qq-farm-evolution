<script setup lang="ts">
import { computed } from 'vue'
import DailyEarningsPanel from '@/components/DailyEarnings.vue'

interface DailyEarnings {
  day: string
  amounts: Record<string, string>
  revision: number
  yesterday?: { day: string, amounts: Record<string, string>, revision: number } | null
}
interface RanchSnapshot {
  level?: number
  levelCub?: string
  levelCap?: number
  levelFromTask?: boolean
  levelState?: string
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
  if (saved.revision === live.revision)
    return (saved.yesterday?.revision ?? -1) > (live.yesterday?.revision ?? -1) ? saved : live
  return saved.revision > live.revision ? saved : live
})
const balances = [{ id: '1007', name: '金券' }, { id: '1008', name: '松果' }]
const progress = computed(() => {
  const state = props.snapshot
  if (!state?.level || state.currentExp == null || state.neededExp == null || Number(state.neededExp) <= 0)
    return null
  return { current: state.currentExp, needed: state.neededExp }
})
</script>

<template>
  <section aria-label="牧场统计" class="ui-card rounded-2xl p-4 lg:p-5">
    <dl class="grid grid-cols-2 gap-x-5 gap-y-3 md:grid-cols-4">
      <div class="col-span-2">
        <dt class="text-xs text-gray-500 dark:text-gray-400">
          牧场经验
          <span v-if="snapshot?.levelCap" class="ml-1 inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 font-medium text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200">
            <span aria-hidden="true" class="i-fas-award" />
            上限 {{ snapshot.levelCap }} 级
          </span>
        </dt>
        <dd v-if="progress" class="mt-1">
          <strong class="tabular-nums">{{ progress.current }} / {{ progress.needed }}</strong>
          <progress aria-label="升到下一级的牧场经验" class="block h-1.5 max-w-sm w-full accent-[var(--theme-primary)]" :value="Number(progress.current)" :max="Number(progress.needed)" />
        </dd>
        <dd v-else-if="snapshot?.level && snapshot.neededExp === null && snapshot.exp != null" class="mt-1">
          <strong v-if="snapshot.levelState === 'max'" class="tabular-nums">{{ snapshot.level }} 级已满级 · 累计经验 {{ snapshot.exp }}</strong>
          <strong v-else class="tabular-nums">至少 {{ snapshot.level }} 级 · 累计经验 {{ snapshot.exp }}</strong>
          <span v-if="snapshot.levelFromTask" class="mt-1 block text-xs opacity-75">根据牧场成长任务进度确认</span>
          <span v-else-if="snapshot.levelCub" class="mt-1 block text-xs opacity-75">根据已解锁的{{ snapshot.levelCub }}确认</span>
        </dd>
        <dd v-else>
          —
        </dd>
      </div>
      <div v-for="item in balances" :key="item.id">
        <dt class="text-xs text-gray-500 dark:text-gray-400">
          {{ item.name }}余额
        </dt>
        <dd class="mt-1 font-semibold tabular-nums">
          {{ snapshot?.currencies?.find(row => row.id === item.id)?.total ?? '—' }}
        </dd>
      </div>
    </dl>
    <DailyEarningsPanel ranch :data="daily" class="mt-4 border-t border-gray-100 pt-4 dark:border-gray-700" />
  </section>
</template>
