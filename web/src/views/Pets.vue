<script setup lang="ts">
import { storeToRefs } from 'pinia'
import PetTravelPanel from '@/components/activity/PetTravelPanel.vue'
import { useAccountStore } from '@/stores/account'

const { currentAccountId } = storeToRefs(useAccountStore())
</script>

<template>
  <main class="mx-auto w-full max-w-6xl space-y-4">
    <header class="flex flex-wrap items-center justify-between gap-3 px-1">
      <div>
        <h1 class="text-2xl font-bold tracking-tight">宠物</h1>
        <p class="mt-1 text-sm text-slate-500 dark:text-slate-400">看家、游历与行囊补给</p>
      </div>
      <RouterLink class="inline-flex min-h-11 items-center gap-2 rounded-xl border border-emerald-500/30 px-4 text-sm font-semibold text-emerald-700 dark:text-emerald-300" to="/activity?panel=dog">
        <span class="i-carbon-security text-lg" /> 守卫喂食
      </RouterLink>
    </header>
    <PetTravelPanel v-if="currentAccountId" :key="currentAccountId" :account-id="String(currentAccountId)" show-roster />
    <div v-else class="rounded-2xl bg-white p-10 text-center text-sm text-gray-500 shadow-sm dark:bg-gray-800">
      先选择农场账号，就可以查看宠物和行程。
    </div>
  </main>
</template>
