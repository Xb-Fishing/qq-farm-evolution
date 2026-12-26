<script setup lang="ts">
import type { WishPhase } from '@/utils/snowy-wish'
import { storeToRefs } from 'pinia'
import { onBeforeUnmount, ref, watch } from 'vue'
import ActivityHeader from '@/components/activity/ActivityHeader.vue'
import FestivalSignInPanel from '@/components/activity/FestivalSignInPanel.vue'
import GameUpdatePanel from '@/components/activity/GameUpdatePanel.vue'
import PetTravelPanel from '@/components/activity/PetTravelPanel.vue'
import QingmeiActivityPanel from '@/components/activity/QingmeiActivityPanel.vue'
import SnowyWishPanel from '@/components/activity/SnowyWishPanel.vue'
import { useAccountStore } from '@/stores/account'
import { useActivityStore } from '@/stores/activity'
import { useStatusStore } from '@/stores/status'

const accountStore = useAccountStore()
const activityStore = useActivityStore()
const statusStore = useStatusStore()
const { currentAccountId, currentAccount } = storeToRefs(accountStore)
const snowPhase = ref<WishPhase | ''>('')
const snowPanel = ref<InstanceType<typeof SnowyWishPanel> | null>(null)
const travelPanel = ref<InstanceType<typeof PetTravelPanel> | null>(null)
const plumPanel = ref<InstanceType<typeof QingmeiActivityPanel> | null>(null)
const plumSeason = ref(false)
let boundaryTimer: ReturnType<typeof setTimeout> | undefined
function updatePlumSeason() {
  const now = Date.now()
  const start = 1797573600000
  const end = 1798214400000
  plumSeason.value = now >= start && now < end
  if (now >= end)
    return
  const nextMidnight = Math.floor((now + 28800000) / 86400000 + 1) * 86400000 - 28800000
  const next = now < start ? start : Math.min(end, nextMidnight)
  boundaryTimer = setTimeout(() => {
    updatePlumSeason()
    if (plumSeason.value)
      void plumPanel.value?.refresh()
  }, Math.min(next - now, 86400000))
}
updatePlumSeason()
onBeforeUnmount(() => clearTimeout(boundaryTimer))
function refreshActivities() {
  void snowPanel.value?.refresh()
  void plumPanel.value?.refresh()
  void travelPanel.value?.refresh()
}
onBeforeUnmount(() => activityStore.cancelActivityReads())
watch(currentAccountId, () => activityStore.clearActivityData(), { flush: 'sync' })
</script>

<template>
  <section class="activity-page space-y-4">
    <ActivityHeader
      :account-name="currentAccount?.name"
      :busy="travelPanel?.busy || snowPanel?.busy"
      :disabled="!currentAccountId"
      @refresh="refreshActivities"
    />
    <div v-if="!currentAccountId" class="rounded-lg bg-white p-10 text-center text-sm text-gray-500 shadow dark:bg-gray-800">
      请先选择账号，再查看活动数据。
    </div>
    <template v-else>
      <nav class="activity-nav" aria-label="活动快速导航">
        <a v-if="snowPhase" href="#snowy-wish" @click="snowPanel?.enter()"><span class="i-fas-snowflake mr-1.5 text-sky-600" />{{ snowPhase === 'main' ? '雪乡祈愿' : '雪乡兑换' }}</a>
        <a href="#pet-travel"><span class="i-fas-paw mr-1.5 text-amber-600" />宠物游历</a>
        <a v-if="plumSeason" href="#qingmei">琼酿换万金（黑布林）</a>
        <a href="#festival-sign-in">节日签到与节令日历</a>
      </nav>
      <SnowyWishPanel
        v-if="snowPhase" ref="snowPanel" :key="`snow-${currentAccountId}-${snowPhase}`"
        :account-id="String(currentAccountId)" :phase="snowPhase"
      />
      <PetTravelPanel :key="`travel-${currentAccountId}`" ref="travelPanel" :account-id="String(currentAccountId)" />
      <QingmeiActivityPanel
        v-if="plumSeason" ref="plumPanel" :key="`qingmei-${currentAccountId}`" :account-id="String(currentAccountId)"
        :receipt-at="statusStore.statusAccountId === String(currentAccountId) ? statusStore.status?.qingmeiReceiptAt : undefined"
        :harvest-at="statusStore.statusAccountId === String(currentAccountId) ? statusStore.status?.qingmeiHarvestAt : undefined"
      />
      <GameUpdatePanel :key="`update-${currentAccountId}`" :open-guard-dog="$route?.query.panel === 'dog'" :account-id="String(currentAccountId || '')" @wish-phase="snowPhase = $event" @open-snow="snowPanel?.enter()" />
      <FestivalSignInPanel :key="`festival-${currentAccountId}`" :account-id="String(currentAccountId)" />
    </template>
  </section>
</template>

<style scoped>
.activity-page {
  min-width: 0;
}
.activity-nav {
  display: flex;
  flex-wrap: wrap;
  gap: 9px;
}
.activity-nav a {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  padding: 8px 12px;
  border: 1px solid var(--surface-border, #dbe3ec);
  border-radius: 9px;
  color: inherit;
  background: var(--surface-1, #fff);
  font-size: 13px;
}
.activity-page :deep(button) {
  min-height: 44px;
}
.activity-page .text-xs {
  overflow-wrap: anywhere;
}
</style>
