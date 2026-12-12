<script setup lang="ts">
import { computed } from 'vue'

interface EarningsDay {
  day: string
  amounts: Record<string, string | number>
}
const props = defineProps<{
  data?: (EarningsDay & { yesterday?: EarningsDay | null }) | null
  ranch?: boolean
}>()

const items = computed(() => props.ranch
  ? [
      { key: '1102', label: '经验', icon: 'i-carbon-growth' },
      { key: '1007', label: '金券', icon: 'i-carbon-ticket' },
      { key: '1008', label: '松果', icon: 'i-carbon-tree' },
      { key: '7002', label: '便便', icon: 'i-fas-poop' },
    ]
  : [
      { key: 'exp', label: '经验', icon: 'i-carbon-growth' },
      { key: 'gold', label: '金币', icon: 'i-fas-coins' },
      { key: 'coupon', label: '点券', icon: 'i-carbon-ticket' },
      { key: 'goldBean', label: '金豆', icon: 'i-carbon-sprout' },
    ])

function amount(value?: number | string) {
  if (value == null || !/^\d+$/.test(String(value)))
    return '—'
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}
</script>

<template>
  <section :aria-label="ranch ? '牧场收益' : '农场收益'" class="earnings">
    <header class="mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
      <h2 class="flex items-center gap-2 text-base font-semibold">
        <span class="i-carbon-chart-line-smooth text-lg text-emerald-600 dark:text-emerald-400" />
        {{ ranch ? '牧场收益' : '农场收益' }}
      </h2>
      <span v-if="data" class="text-xs text-gray-500 dark:text-gray-400">{{ data.day }} · 北京时间</span>
    </header>
    <dl class="earnings-grid">
      <div v-for="(item, index) in items" :key="item.key" class="min-w-0 rounded-xl p-3" :class="index ? 'bg-slate-50 dark:bg-slate-700/40' : 'bg-emerald-50 text-emerald-800 dark:bg-emerald-500/10 dark:text-emerald-300'">
        <dt class="flex items-center gap-1 text-xs font-medium">
          <span :class="item.icon" />今日{{ item.label }}
        </dt>
        <dd class="my-1 text-lg font-bold leading-tight tabular-nums">
          {{ amount(data?.amounts[item.key]) }}
        </dd>
        <dd class="text-xs text-gray-500 tabular-nums dark:text-gray-400" :title="data?.yesterday?.day">
          昨日 {{ amount(data?.yesterday?.amounts[item.key]) }}
        </dd>
      </div>
    </dl>
    <p class="mt-2 text-xs text-gray-500 leading-relaxed dark:text-gray-400">
      {{ ranch ? '按已确认的牧场奖励和出售回执统计' : '仅累计在线期间观测到的增加额，未扣除支出' }}<span v-if="!data?.yesterday"> · — 表示暂无记录</span>
    </p>
  </section>
</template>

<style scoped>
.earnings {
  container-type: inline-size;
}
.earnings-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.625rem;
  overflow-wrap: anywhere;
}
@container (min-width: 34rem) {
  .earnings-grid {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
}
</style>
