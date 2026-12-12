<script setup lang="ts">
import { storeToRefs } from 'pinia'
import { computed, ref, watch, watchEffect } from 'vue'
import { RouterLink } from 'vue-router'
import RanchPanel from '@/components/activity/RanchPanel.vue'
import RanchStats from '@/components/activity/RanchStats.vue'
import CheckCountdowns from '@/components/CheckCountdowns.vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import { useAccountStore } from '@/stores/account'
import { useRanchStore } from '@/stores/ranch'
import { useStatusStore } from '@/stores/status'

const accountStore = useAccountStore()
const ranch = useRanchStore()
const status = useStatusStore()
const { currentAccountId, currentAccount } = storeToRefs(accountStore)
const panel = ref<InstanceType<typeof RanchPanel> | null>(null)

const snapshot = computed<any>(() => ranch.accountId === String(currentAccountId.value) ? ranch.state : null)
const facilities = computed<any[]>(() => snapshot.value?.facilities || [])
const animals = computed<any[]>(() => snapshot.value?.animals || [])
const cubs = computed<any[]>(() => snapshot.value?.cubs || [])
const tasks = computed<any[]>(() => snapshot.value?.tasks || [])
const inventory = computed<any[]>(() => snapshot.value?.inventory || [])

const producers = computed(() => animals.value.filter(row => row.canProduce).length)
const harvests = computed(() => animals.value.filter(row => row.canHarvest).length
  + facilities.value.reduce((n, row) => n + (row.ranch?.shelves?.filter((s: any) => s.canCollect).length || 0), 0))
const hazards = computed(() => facilities.value.reduce((n, row) => n + (row.ranch?.hazards?.length || 0), 0))
const claimable = computed(() => tasks.value.filter(row => row.canClaim).length)
const saleBatches = computed(() => inventory.value.filter(row => row.canSell === true).length)
const cubTotal = computed(() => cubs.value.reduce((n, row) => n + Number(row.count || 0), 0))
const grass = computed(() => snapshot.value?.grass ?? '—')
const level = computed(() => snapshot.value?.level || 0)
watchEffect(() => {
  const data = snapshot.value
  const day = status.currentStatusReady && status.status?.ranchClaimedGiftDay
  if (day && day === data?.dailyEarnings?.day && data?.mallGift && data.mallGift.status !== 'claimed')
    data.mallGift = { ...data.mallGift, status: 'claimed' }
})
// Let the operation review finish before refreshing. A manual quote belongs
// to the user and must not be cancelled by an unrelated automation update.
let refreshed = ''
watch(() => {
  const revision = status.currentStatusReady && status.status?.ranchStateRevision
  if (!snapshot.value || !revision || revision <= (snapshot.value.automaticRevision ?? 0))
    return ''
  if (ranch.blocked || ranch.quote || ranch.reviewNotice || ranch.savingAutomation)
    return ''
  return `${currentAccountId.value}:${revision}`
}, (key) => {
  if (key && key !== refreshed) {
    refreshed = key
    void panel.value?.refresh()
  }
})
const giftReady = computed(() => snapshot.value?.mallGift?.status === 'ready')
const connected = computed(() => !!(snapshot.value && !ranch.error))

const metrics = computed(() => [
  { key: 'grass', label: '牧草库存', value: String(grass.value), icon: 'i-fas-seedling', tone: 'text-emerald-500' },
  { key: 'produce', label: '可生产', value: connected.value ? String(producers.value) : '—', icon: 'i-fas-egg', tone: 'text-sky-500' },
  { key: 'harvest', label: '可收获', value: connected.value ? String(harvests.value) : '—', icon: 'i-fas-box-open', tone: 'text-indigo-500' },
  { key: 'clean', label: '待清理', value: connected.value ? String(hazards.value) : '—', icon: 'i-fas-broom', tone: 'text-rose-500' },
  { key: 'task', label: '任务可领', value: connected.value && snapshot.value?.tasksState === 'known' ? String(claimable.value) : '—', icon: 'i-fas-clipboard-check', tone: 'text-violet-500' },
])

function refresh() {
  void panel.value?.refresh()
}
</script>

<template>
  <section class="ranch-page space-y-4">
    <header class="ranch-hero relative overflow-hidden rounded-2xl">
      <div class="ranch-hero__glow ranch-hero__glow--one" />
      <div class="ranch-hero__glow ranch-hero__glow--two" />
      <div class="relative flex flex-col gap-4 p-5 sm:flex-row sm:items-center sm:justify-between">
        <div class="min-w-0 flex items-center gap-4">
          <span class="ranch-hero__badge grid h-14 w-14 shrink-0 place-items-center rounded-2xl">
            <span class="i-fas-horse text-2xl" />
          </span>
          <div class="min-w-0">
            <div class="flex flex-wrap items-center gap-2">
              <h1 class="text-xl text-white font-bold tracking-wide">
                牧场经营
              </h1>
              <span v-if="level" class="rounded-full bg-white/15 px-2.5 py-0.5 text-xs text-amber-100 font-semibold">Lv.{{ level }}</span>
              <span class="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs" :class="connected ? 'bg-emerald-400/20 text-emerald-100' : 'bg-white/10 text-white/70'">
                <span class="h-1.5 w-1.5 rounded-full" :class="connected ? 'bg-emerald-300' : 'bg-white/50'" />
                {{ connected ? '牧场数据已同步' : (ranch.loading ? '牧场同步中' : '牧场尚未同步') }}
              </span>
            </div>
            <p class="mt-1 text-xs text-emerald-50/80">
              当前账号 {{ currentAccount?.name || '未选择' }} · 动物生产、收获、补草与好友牧场都在这里
            </p>
          </div>
        </div>
        <div class="flex shrink-0 flex-wrap items-center gap-2">
          <RouterLink
            to="/personal"
            class="min-h-10 inline-flex items-center gap-1.5 rounded-lg bg-white/10 px-3 text-sm text-emerald-50 transition hover:bg-white/20"
          >
            <span class="i-carbon-sprout" />
            返回农场
          </RouterLink>
          <RouterLink :to="{ path: '/activity', query: { panel: 'dog' } }" class="rounded-lg bg-white/10 px-3 py-2 text-sm text-emerald-50 hover:bg-white/20">
            守卫犬与喂食
          </RouterLink>
          <BaseButton :loading="ranch.loading" :disabled="!currentAccountId || ranch.operating" @click="refresh">
            刷新牧场
          </BaseButton>
        </div>
      </div>
    </header>

    <div v-if="!currentAccountId" class="rounded-xl bg-white p-10 text-center text-sm text-gray-500 shadow-sm dark:bg-gray-800">
      请先选择账号，再查看牧场数据。
    </div>
    <template v-else>
      <RanchStats :snapshot="snapshot" :live-earnings="status.currentStatusReady ? status.status?.ranchDailyEarnings : null" />
      <div class="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5">
        <article v-for="item in metrics" :key="item.key" class="ranch-metric rounded-xl bg-white p-3.5 shadow-sm dark:bg-gray-800">
          <div class="flex items-center justify-between text-xs text-gray-500 dark:text-gray-400">
            <span>{{ item.label }}</span>
            <span :class="[item.icon, item.tone]" />
          </div>
          <div class="mt-1.5 text-2xl font-bold tabular-nums">
            {{ item.value }}
          </div>
        </article>
      </div>

      <div class="grid gap-2 rounded-xl bg-white p-3 shadow-sm sm:grid-cols-3 dark:bg-gray-800">
        <div class="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
          <span class="i-fas-horse text-emerald-500" />
          幼崽库存 <strong class="tabular-nums">{{ connected ? cubTotal : '—' }}</strong>
        </div>
        <div class="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
          <span class="i-fas-shopping-basket text-amber-500" />
          可出售批次 <strong class="tabular-nums">{{ connected ? saleBatches : '—' }}</strong>
        </div>
        <div class="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
          <span class="i-fas-gift text-rose-500" />
          每日礼包
          <button type="button" class="font-semibold underline" :class="giftReady ? 'text-rose-500' : 'text-gray-500'" :disabled="ranch.loading || ranch.operating || ranch.preparing || ranch.acknowledging" @click="panel?.refresh('mallGift')">
            {{ ranch.mallGiftLabel }}
          </button>
        </div>
      </div>

      <CheckCountdowns ranch />
      <RanchPanel ref="panel" :account-id="String(currentAccountId)" />
    </template>
  </section>
</template>

<style scoped>
.ranch-page {
  min-width: 0;
}
.ranch-hero {
  background:
    radial-gradient(120% 160% at 100% 0%, rgba(251, 191, 36, 0.35), transparent 55%),
    linear-gradient(115deg, #14532d 0%, #0f766e 55%, #0e7490 100%);
  box-shadow: 0 18px 40px -22px rgba(6, 78, 59, 0.75);
}
.ranch-hero__glow {
  position: absolute;
  border-radius: 9999px;
  filter: blur(48px);
  pointer-events: none;
}
.ranch-hero__glow--one {
  width: 16rem;
  height: 16rem;
  right: -4rem;
  top: -6rem;
  background: rgba(250, 204, 21, 0.35);
}
.ranch-hero__glow--two {
  width: 12rem;
  height: 12rem;
  left: 35%;
  bottom: -7rem;
  background: rgba(45, 212, 191, 0.35);
}
.ranch-hero__badge {
  background: rgba(255, 255, 255, 0.14);
  color: #ecfdf5;
  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.18);
}
.ranch-metric {
  transition:
    transform 0.18s ease,
    box-shadow 0.18s ease;
}
.ranch-metric:hover {
  transform: translateY(-2px);
  box-shadow: 0 10px 24px -16px rgba(15, 118, 110, 0.6);
}
</style>
