<script setup lang="ts">
import BaseButton from '@/components/ui/BaseButton.vue'

type ShopTab = 'seed' | 'rare' | 'pet' | 'decoration' | 'mall' | 'mystery'

defineProps<{
  tab: ShopTab
  ascending: boolean
  loading: boolean
  disabled: boolean
}>()

const emit = defineEmits<{
  (e: 'update:tab', value: ShopTab): void
  (e: 'toggleAscending'): void
  (e: 'refresh'): void
}>()

const L = {
  seed: '\u79CD\u5B50\u5546\u5E97',
  pet: '\u5BA0\u7269\u5546\u5E97',
  decoration: '\u88C5\u626E\u5546\u5E97',
  mall: '\u9053\u5177\u5546\u5E97',
  mystery: '\u795E\u79D8\u5546\u4EBA',
  asc: '\u7B49\u7EA7\u5347\u5E8F',
  desc: '\u7B49\u7EA7\u964D\u5E8F',
  refresh: '\u5237\u65B0',
}

const tabs: Array<{ value: ShopTab, label: string }> = [
  { value: 'seed', label: L.seed },
  { value: 'rare', label: '稀有种子' },
  { value: 'pet', label: L.pet },
  { value: 'decoration', label: L.decoration },
  { value: 'mall', label: L.mall },
  { value: 'mystery', label: L.mystery },
]

function tabClasses(active: boolean) {
  return active
    ? 'text-white shadow-sm'
    : 'text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700'
}
</script>

<template>
  <div class="min-w-0 flex flex-wrap items-center gap-2">
    <nav aria-label="切换商店" class="grid grid-cols-3 min-w-0 w-full gap-0.5 rounded-xl bg-gray-100 p-1 sm:grid-cols-6 lg:w-auto lg:flex-1 dark:bg-gray-900">
      <button
        v-for="item in tabs"
        :key="item.value"
        type="button"
        :aria-pressed="tab === item.value"
        class="min-h-10 min-w-0 rounded-lg px-1 text-sm font-medium transition"
        :class="tabClasses(tab === item.value)"
        :style="tab === item.value ? { backgroundColor: 'var(--theme-primary)' } : {}"
        @click="emit('update:tab', item.value)"
      >
        {{ item.label }}
      </button>
    </nav>
    <BaseButton v-if="tab === 'seed'" variant="outline" class="min-h-10 flex-1 lg:w-28 lg:flex-none" @click="emit('toggleAscending')">
      {{ ascending ? L.asc : L.desc }}
    </BaseButton>
    <BaseButton class="min-h-10 flex-1 lg:w-24 lg:flex-none" variant="outline" :loading="loading" :disabled="disabled" @click="emit('refresh')">
      <span class="i-carbon-renew mr-1" aria-hidden="true" />{{ L.refresh }}
    </BaseButton>
  </div>
</template>
