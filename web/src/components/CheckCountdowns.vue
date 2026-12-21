<script setup lang="ts">
import { useIntervalFn } from '@vueuse/core'
import { computed, ref } from 'vue'
import { useStatusStore } from '@/stores/status'
import { formatBeijingMinute, formatDuration } from '@/utils/duration'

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
  if (seconds == null || !Number.isFinite(Number(seconds)))
    return '--:--:--'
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
  // Anchor the clock to the same snapshot as the countdown. A late or
  // fractional browser tick must not push the target into the next minute.
  const at = left && store.statusReceivedAt ? formatBeijingMinute(store.statusReceivedAt + seconds * 1000) : ''
  return { at, time: left ? formatDuration(left) : '已到收获时间' }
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
  <section class="countdowns ui-card" aria-label="下次检查倒计时">
    <header>
      <h2 class="inline-flex items-center gap-2 text-base font-semibold">
        <span class="i-carbon-time text-lg text-[var(--theme-primary)]" />下次检查
      </h2>
      <span v-if="helpExpCapped" class="text-xs text-amber-700 dark:text-amber-300" title="今日农场帮助经验已达上限。开启自动帮忙时只帮有护主犬的好友，北京时间 0 点恢复普通帮助。牧场好友清理照常。">
        帮助经验上限
      </span>
    </header>
    <div v-if="nextHarvest" class="harvest">
      <span class="inline-flex items-center gap-2">
        <span class="i-carbon-crop-growth text-lg" />最近收获
        <time v-if="nextHarvest.at" class="font-semibold tabular-nums" title="预计收获时间（北京）">{{ nextHarvest.at }}</time>
      </span>
      <strong>{{ nextHarvest.time }}</strong>
    </div>
    <dl>
      <div>
        <dt><span :class="ranch ? 'i-fas-horse' : 'i-carbon-sprout'" />{{ ranch ? '牧场' : '农场' }}</dt>
        <dd>{{ nextFarmCheck }}</dd>
      </div>
      <div>
        <dt><span class="i-carbon-user-multiple" />帮助</dt>
        <dd>{{ nextHelpCheck }}</dd>
      </div>
      <div>
        <dt><span class="i-carbon-run" />{{ ranch ? '偷产物' : '偷菜' }}</dt>
        <dd>{{ nextStealCheck }}</dd>
      </div>
    </dl>
    <p v-if="nextStealKnown" class="hint" :title="ranch ? '根据好友动物生产和货架的最近一次观察安排复查' : '根据好友农田的最近一次观察安排检查'">
      <span class="i-carbon-information" />{{ nextStealKnown }}
    </p>
  </section>
</template>

<style scoped>
.countdowns {
  container-type: inline-size;
  min-width: 0;
  padding: 1rem 1.1rem;
  border-radius: 1.1rem;
  display: flex;
  flex-direction: column;
  gap: 0.78rem;
  justify-content: space-between;
  font-variant-numeric: tabular-nums;
}
header,
.harvest,
dt,
.hint {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.35rem;
}
header,
.harvest {
  justify-content: space-between;
}
.harvest {
  font-size: 0.85rem;
  font-weight: 550;
  padding: 0.72rem 0.84rem;
  border-radius: 0.8rem;
  color: var(--theme-primary);
  background: color-mix(in srgb, var(--theme-primary) 8%, transparent);
}
.harvest strong {
  font-size: 1.15rem;
  font-weight: 700;
}
dl {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0.45rem;
}
dt {
  font-size: 0.78rem;
  color: var(--muted-text);
}
dt > span {
  font-size: 0.98rem;
}
dd {
  font-size: clamp(0.76rem, 5cqi, 0.97rem);
  font-weight: 650;
  margin-top: 0.28rem;
  overflow-wrap: anywhere;
}
.hint {
  color: var(--muted-text);
  font-size: 0.71rem;
}
@container (max-width: 17.5rem) {
  dl {
    grid-template-columns: 1fr;
  }
  dl > div {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 0.5rem;
  }
  dd {
    margin-top: 0;
  }
}
</style>
