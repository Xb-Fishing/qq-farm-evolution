<script setup lang="ts">
import type { RestaurantHistory } from '@/composables/useRestaurant'
import { computed, ref } from 'vue'
import { localTime } from '@/composables/useRestaurant'

const props = defineProps<{ history: RestaurantHistory, pending: number }>()
const week = ref(false)
const source = ref<'all' | 'automatic' | 'manual'>('all')
const filter = [['all', '全部'], ['automatic', '仅托管'], ['manual', '仅手动']] as const
const statusName = {
  confirmed: '已确认',
  rejected: '未执行',
  reconciled: '已核对现状',
  checked: '人工核对',
  pending: '待核对',
  expired: '跨期未确认',
}
function selected(row: { day: string, automatic: boolean }) {
  return (week.value || row.day === props.history.day)
    && (source.value === 'all' || row.automatic === (source.value === 'automatic'))
}
const recent = computed(() => props.history.recent.filter(selected))
function empty() {
  return { confirmed: 0, verified: 0, rejected: 0, paid: 0n, coins: 0n, xp: 0n }
}
const summary = computed(() => {
  const total = empty()
  const groups = new Map<string, ReturnType<typeof empty>>()
  for (const row of props.history.entries.filter(selected)) {
    const current = groups.get(row.label) ?? empty()
    for (const aggregate of [total, current]) {
      aggregate.confirmed += row.confirmed
      aggregate.rejected += row.rejected
      aggregate.verified += row.checked + row.reconciled
      aggregate.paid += BigInt(row.paid)
      aggregate.coins += BigInt(row.coins)
      aggregate.xp += BigInt(row.xp)
    }
    groups.set(row.label, current)
  }
  return { total, groups: Array.from(groups) }
})
const metrics = computed(() => {
  const s = summary.value.total
  return [
    ['确认操作', s.confirmed],
    ['确认支出', s.paid],
    ['回执获得', s.coins],
    ['餐厅经验', s.xp],
    ['仅核对', s.verified],
    ['未执行', s.rejected],
  ] as const
})
</script>

<template>
  <section id="restaurant-history" class="auto-block auto-stack" aria-label="餐厅经营记录">
    <header class="auto-row">
      <div class="options" role="group" aria-label="记录日期">
        <button type="button" :aria-pressed="!week" @click="week = false">
          今日
        </button>
        <button type="button" :aria-pressed="week" @click="week = true">
          近 7 天
        </button>
      </div>
      <div class="options" role="group" aria-label="操作来源">
        <button v-for="[key, name] in filter" :key="key" type="button" :aria-pressed="source === key" @click="source = key">
          {{ name }}
        </button>
      </div>
    </header>
    <dl class="results">
      <div v-for="[name, value] in metrics" :key="name">
        <dt class="auto-muted">
          {{ name }}
        </dt><dd>{{ value.toLocaleString('zh-CN') }}</dd>
      </div>
    </dl>
    <p class="auto-caption">
      按发起日期统计，北京时间 {{ history.day }}。支出和获得均为美食金币，只计已确认的回执。仅核对现状或人工标记不会计入收益。
      <span v-if="pending">当前账号还有 {{ pending }} 项待核对。</span>
    </p>
    <div v-if="source !== 'manual' && history.checks?.length">
      <h3 class="auto-title">
        托管最近检查
      </h3>
      <p class="auto-caption">
        每项保留最近一次状态，未执行的检查不计入操作次数。
      </p>
      <ul class="checks">
        <li v-for="entry in history.checks" :key="entry.view">
          <strong>{{ entry.label }}</strong>
          <span class="auto-caption">{{ localTime(entry.at) }}</span>
          <p>{{ entry.message }}</p>
        </li>
      </ul>
    </div>
    <div v-if="summary.groups.length" class="breakdown">
      <div v-for="[label, row] in summary.groups" :key="label" class="auto-row">
        <strong>{{ label }}</strong>
        <div class="figures">
          <span v-if="row.confirmed">确认 {{ row.confirmed }} 次</span>
          <span v-if="row.verified">核对 {{ row.verified }} 次</span>
          <span v-if="row.rejected">未执行 {{ row.rejected }} 次</span>
          <span v-if="row.paid">支出 {{ row.paid.toLocaleString('zh-CN') }}</span>
          <span v-if="row.coins">获得 {{ row.coins.toLocaleString('zh-CN') }}</span>
          <span v-if="row.xp">经验 +{{ row.xp.toLocaleString('zh-CN') }}</span>
        </div>
      </div>
    </div>
    <div>
      <h3 class="auto-title">
        最近操作
      </h3>
      <p class="auto-caption">
        保留最近 60 笔，核对后在原记录更新结果。
      </p>
      <ul v-if="recent.length" class="log">
        <li v-for="(row, index) in recent" :key="index" class="auto-row">
          <div>
            <strong>{{ row.label }}</strong>
            <span class="auto-caption"> · {{ row.automatic ? '托管' : '手动' }} · {{ localTime(row.at) }}</span>
            <p v-if="row.status === 'checked' || row.status === 'reconciled'" class="auto-caption">
              核对时间 {{ localTime(row.updatedAt) }}
            </p>
          </div>
          <div class="figures">
            <span v-if="row.paid !== '0'">支出 {{ row.paid }}</span>
            <span v-if="row.coins !== '0'">获得 {{ row.coins }}</span>
            <span v-if="row.xp !== '0'">经验 +{{ row.xp }}</span>
            <span :class="{ 'auto-pending': row.status === 'pending' }">{{ statusName[row.status] }}</span>
          </div>
        </li>
      </ul>
      <p v-else class="auto-muted py-4 text-center">
        暂无符合条件的操作记录。
      </p>
    </div>
  </section>
</template>

<style scoped>
.options,
.figures {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.25rem;
}
.options {
  background: var(--surface-3);
  padding: 0.25rem;
  border-radius: 0.8rem;
}
.options button {
  min-height: 2.35rem;
  padding: 0.3rem 0.7rem;
  border-radius: 0.6rem;
  font-size: 0.875rem;
}
.options [aria-pressed='true'] {
  color: var(--theme-primary);
  font-weight: 600;
  background: var(--surface-1);
  box-shadow: var(--surface-shadow-soft);
}
.checks {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr));
  gap: 0.55rem;
  margin-top: 0.5rem;
}
.checks li {
  background: var(--surface-2);
  padding: 0.75rem;
  border-radius: 0.7rem;
  font-size: 0.875rem;
}
.checks strong {
  margin-right: 0.45rem;
}
.checks p {
  margin-top: 0.2rem;
}
.results {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 0.55rem;
}
.results div {
  padding: 0.65rem;
  border-radius: 0.7rem;
  background: var(--surface-2);
}
.results dd {
  margin-top: 0.2rem;
  font-size: 1.15rem;
  font-weight: 650;
  overflow-wrap: anywhere;
}
.figures {
  column-gap: 0.7rem;
  font-size: 0.875rem;
  overflow-wrap: anywhere;
}
.breakdown > div,
.log li {
  padding: 0.6rem 0;
  border-bottom: 1px solid var(--surface-border);
}
.log {
  max-height: 23rem;
  overflow-y: auto;
}
@container restaurant (max-width: 48rem) {
  .results {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}
@container restaurant (max-width: 24rem) {
  .results {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
