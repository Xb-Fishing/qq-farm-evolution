<script setup lang="ts">
import { storeToRefs } from 'pinia'
import { computed, ref, watch, watchEffect } from 'vue'
import { RouterLink } from 'vue-router'
import RanchPanel from '@/components/activity/RanchPanel.vue'
import RanchStats from '@/components/activity/RanchStats.vue'
import CheckCountdowns from '@/components/CheckCountdowns.vue'
import FarmHeader from '@/components/overview/FarmHeader.vue'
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
const level = computed(() => {
  const value = snapshot.value?.level || 0
  return value && snapshot.value?.neededExp === null && snapshot.value.levelState !== 'max' ? String(value) + '+' : value
})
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
const automationState = computed(() => {
  const policy = snapshot.value && ranch.automation?.policy
  if (!policy)
    return ''
  return policy.enabled ? '托管已开启' : '托管已关闭'
})
const giftReady = computed(() => snapshot.value?.mallGift?.status === 'ready')
const connected = computed(() => !!(snapshot.value && !ranch.error))

const metrics = computed(() => [
  { key: 'grass', label: '牧草库存', value: connected.value ? String(grass.value) : '—', icon: 'i-fas-seedling', tone: 'text-emerald-500' },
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
    <div class="ranch-overview grid gap-4">
      <FarmHeader
        ranch title="牧场经营" :level="level" :active="connected"
        :state="connected ? '牧场数据已同步' : (ranch.loading ? '牧场同步中' : '牧场尚未同步')"
      >
        <template #hint>
          <span v-if="automationState" class="text-xs">{{ automationState }}</span>
        </template>
        <p class="mt-2 truncate text-sm" :title="currentAccount?.name">
          {{ currentAccount?.name || '尚未选择账号' }}
        </p>
        <template #actions>
          <button type="button" class="farm-action primary" :aria-busy="ranch.loading" :disabled="!currentAccountId || ranch.loading || ranch.operating" @click="refresh">
            <span class="i-carbon-renew" />{{ ranch.loading ? '同步中' : '刷新牧场' }}
          </button>
          <RouterLink :to="{ path: '/activity', query: { panel: 'dog' } }" class="farm-action">
            <span class="i-fas-dog" />守卫犬与喂食
          </RouterLink>
          <RouterLink to="/personal" class="farm-action">
            <span class="i-carbon-sprout" />返回农场
          </RouterLink>
        </template>
      </FarmHeader>
      <template v-if="currentAccountId">
        <CheckCountdowns ranch />
      </template>
    </div>

    <div v-if="!currentAccountId" class="rounded-xl bg-white p-10 text-center text-sm text-gray-500 shadow-sm dark:bg-gray-800">
      请先选择账号，再查看牧场数据。
    </div>
    <template v-else>
      <section class="ui-card min-w-0 rounded-2xl p-4 lg:p-5" aria-label="牧场生产情况">
        <div class="ranch-metrics">
          <article v-for="item in metrics" :key="item.key" class="min-w-0">
            <div class="flex items-center justify-between text-xs text-gray-500 dark:text-gray-400">
              <span>{{ item.label }}</span>
              <span :class="[item.icon, item.tone]" />
            </div>
            <div class="[overflow-wrap:anywhere] mt-1.5 text-xl font-bold tabular-nums">
              {{ item.value }}
            </div>
          </article>
        </div>

        <div class="ranch-meta mt-3 flex flex-wrap items-center gap-x-6 gap-y-3 pt-3">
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
            <button type="button" class="gift-link" :class="{ ready: giftReady }" :disabled="ranch.loading || ranch.operating || ranch.preparing || ranch.acknowledging" @click="panel?.refresh('mallGift')">
              {{ ranch.mallGiftLabel }}
            </button>
          </div>
        </div>
      </section>
      <RanchStats :snapshot="snapshot" :live-earnings="status.currentStatusReady ? status.status?.ranchDailyEarnings : null" />
      <RanchPanel ref="panel" :account-id="String(currentAccountId)" />
    </template>
  </section>
</template>

<style scoped>
.ranch-page {
  min-width: 0;
  container: ranch-page / inline-size;
}
.ranch-metrics {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 1.5rem;
}
.ranch-metrics article + article {
  border-left: 1px solid var(--surface-border);
  padding-left: 1.4rem;
}
.ranch-meta {
  border-top: 1px solid var(--surface-border);
}
.gift-link {
  color: var(--theme-primary);
  font-weight: 600;
  min-height: 2rem;
  padding: 0.3rem 0.65rem;
  border-radius: 0.55rem;
  background: var(--surface-3);
}
.gift-link.ready {
  color: #b33750;
  background: #ffe3e8;
}
.gift-link:hover {
  text-decoration: underline;
}
.gift-link:disabled {
  opacity: 0.6;
}
@container ranch-page (min-width: 50rem) {
  .ranch-overview:has(> :nth-child(2)) {
    grid-template-columns: minmax(0, 1.9fr) minmax(20rem, 1fr);
  }
}
@container ranch-page (max-width: 43rem) {
  .ranch-metrics {
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 0.9rem;
  }
  .ranch-metrics article + article {
    border-left: 0;
    padding-left: 0;
  }
}
@container ranch-page (max-width: 20rem) {
  .ranch-metrics {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
