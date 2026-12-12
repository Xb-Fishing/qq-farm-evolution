<script setup lang="ts">
import { storeToRefs } from 'pinia'
import { onBeforeUnmount, ref, watch } from 'vue'
import FestivalSignInPanel from '@/components/activity/FestivalSignInPanel.vue'
import GameUpdatePanel from '@/components/activity/GameUpdatePanel.vue'
import PetTravelPanel from '@/components/activity/PetTravelPanel.vue'
import SweetPotatoActivityPanel from '@/components/activity/SweetPotatoActivityPanel.vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import { useAccountStore } from '@/stores/account'
import { useActivityStore } from '@/stores/activity'

const accountStore = useAccountStore()
const activityStore = useActivityStore()
const { currentAccountId, currentAccount } = storeToRefs(accountStore)
const travelPanel = ref<InstanceType<typeof PetTravelPanel> | null>(null)
const sweetPotatoPanel = ref<InstanceType<typeof SweetPotatoActivityPanel> | null>(null)
function refreshActivities() {
  void travelPanel.value?.refresh()
  void sweetPotatoPanel.value?.refresh()
}
onBeforeUnmount(() => activityStore.cancelActivityReads())
watch(currentAccountId, () => activityStore.clearActivityData(), { flush: 'sync' })
</script>

<template>
  <section class="activity-page space-y-4">
    <header class="relative overflow-hidden rounded-xl from-slate-800 via-sky-800 to-indigo-900 bg-gradient-to-r shadow-sm">
      <div class="absolute h-64 w-64 rounded-full bg-sky-300/15 blur-3xl -right-12 -top-20" />
      <div class="relative flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
        <div class="min-w-0 flex items-center gap-3">
          <span class="grid h-12 w-12 shrink-0 place-items-center rounded-xl bg-white/10 text-3xl text-sky-100"><span class="i-carbon-events" /></span>
          <div>
            <h1 class="text-xl text-white font-bold">
              活动中心
            </h1>
            <div class="mt-1 text-xs text-sky-100/75">
              当前账号 {{ currentAccount?.name || '未选择' }} · 查看进行中的活动与奖励
            </div>
          </div>
        </div>
        <BaseButton variant="primary" :loading="sweetPotatoPanel?.loading || travelPanel?.busy" :disabled="!currentAccountId" @click="refreshActivities">
          刷新
        </BaseButton>
      </div>
    </header>
    <div v-if="!currentAccountId" class="rounded-lg bg-white p-10 text-center text-sm text-gray-500 shadow dark:bg-gray-800">
      请先选择账号，再查看活动数据。
    </div>
    <template v-else>
      <nav class="activity-nav" aria-label="活动快速导航">
        <a href="#pet-travel"><span class="i-fas-paw mr-1.5 text-amber-600" />宠物游历</a>
        <a v-if="sweetPotatoPanel?.available" href="#sweet-potato">以薯换福</a>
        <a href="#festival-sign-in">节日签到与节令日历</a>
      </nav>
      <PetTravelPanel :key="`travel-${currentAccountId}`" ref="travelPanel" :account-id="String(currentAccountId)" />
      <SweetPotatoActivityPanel ref="sweetPotatoPanel" :account-id="String(currentAccountId)" />
      <GameUpdatePanel :key="`update-${currentAccountId}`" :open-guard-dog="$route?.query.panel === 'dog'" :account-id="String(currentAccountId || '')" />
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
