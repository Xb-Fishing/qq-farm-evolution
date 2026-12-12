<script setup lang="ts">
import BaseButton from '@/components/ui/BaseButton.vue'

defineProps<{
  accountName?: string
  busy?: boolean
  disabled: boolean
}>()
const emit = defineEmits<{ refresh: [] }>()
</script>

<template>
  <header class="relative overflow-hidden rounded-xl from-slate-800 via-sky-800 to-indigo-900 bg-gradient-to-r shadow-sm">
    <div class="absolute h-64 w-64 rounded-full bg-sky-300/15 blur-3xl -right-12 -top-20" />
    <div class="relative flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
      <div class="min-w-0 flex items-center gap-3">
        <span class="grid h-12 w-12 shrink-0 place-items-center rounded-xl bg-white/10 text-3xl text-sky-100"><span class="i-carbon-events" aria-hidden="true" /></span>
        <div>
          <h1 class="text-xl text-white font-bold">
            活动中心
          </h1>
          <div class="mt-1 break-words text-xs text-sky-100">
            当前账号 {{ accountName || '未选择' }} · 查看进行中的活动与奖励
          </div>
        </div>
      </div>
      <BaseButton variant="primary" :loading="busy" :disabled="disabled" @click="emit('refresh')">
        刷新
      </BaseButton>
    </div>
  </header>
</template>
