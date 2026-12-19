<script setup lang="ts">
import { computed, ref } from 'vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import { exactText } from '@/utils/commerce-quantity'

const props = defineProps<{
  item: any
  disabled?: boolean
}>()
const emit = defineEmits<{
  (e: 'buy', item: any): void
}>()
const failedImage = ref('')
const collected = computed(() => props.item.claimState === 'claimed' || (props.item.isFree && props.item.soldOut))
const free = computed(() => props.item.isFree && props.item.price?.free !== false)
const label = computed(() => {
  if (collected.value)
    return props.item.limit?.limitType === 1 ? '今日已领' : '已领取'
  if (props.item.soldOut)
    return '已售罄'
  if (!props.item.canBuy)
    return props.item.purchaseBlockedReason || '暂不可购买'
  return free.value ? '领取礼包' : '选择购买数量'
})
</script>

<template>
  <article
    class="mall-card min-w-0 flex flex-col gap-3 border rounded-2xl p-4 text-gray-900 dark:text-gray-100"
    :class="free && item.canBuy
      ? 'border-emerald-300 bg-emerald-50 dark:border-emerald-800 dark:bg-emerald-950'
      : 'border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800'"
  >
    <div class="flex items-center gap-3">
      <div class="flex shrink-0 items-center justify-center rounded-xl bg-gray-50 p-1 dark:bg-gray-900">
        <img v-if="item.images?.[0] && failedImage !== item.images[0]" :src="item.images[0]" alt="" class="h-12 w-12 object-contain" @error="failedImage = item.images[0]">
        <div v-else class="i-carbon-gift h-10 w-10 text-emerald-600" aria-hidden="true" />
      </div>
      <div class="min-w-0 flex-1">
        <h3 class="break-words text-sm font-semibold">
          {{ item.name }}
        </h3>
        <div class="mt-1 flex flex-wrap items-center gap-2 text-sm font-semibold tabular-nums">
          <span v-if="free" class="text-emerald-700 dark:text-emerald-300">免费</span>
          <span v-else-if="item.price?.amountDec && item.currencyName">{{ exactText(item.price.amountDec) }} {{ item.currencyName }}</span>
          <span v-else>暂不出售</span>
          <span v-if="item.discount && !free" class="rounded-md bg-amber-100 px-1.5 py-0.5 text-xs text-amber-900">{{ item.discount }}</span>
        </div>
      </div>
    </div>
    <ul class="flex-1 text-sm text-gray-600 space-y-1.5 dark:text-gray-300" aria-label="每份包含">
      <li v-for="(reward, index) in item.items" :key="index" class="flex justify-between gap-2">
        <span class="break-words">{{ reward.name }}</span>
        <span class="shrink-0 font-medium tabular-nums">× {{ exactText(reward.countDec) }}</span>
      </li>
    </ul>
    <p class="border-t border-gray-200 pt-3 text-xs text-gray-600 dark:border-gray-700 dark:text-gray-300">
      <template v-if="collected">
        {{ item.limit?.limitType === 1 ? '今日额度已用完，明日再领' : '本期奖励已领取' }}
      </template>
      <template v-else-if="item.limit?.present && item.limit?.remainingDec != null">
        {{ item.limit.periodLabel || '本期' }}剩余 {{ exactText(item.limit.remainingDec) }} / {{ exactText(item.limit.limitCountDec) }} 份
      </template>
      <template v-else-if="item.catalogRestricted === null && !item.limit?.present && !item.invalidReason">
        无限购 · 单次最多 99 份
      </template>
      <template v-else>
        {{ item.invalidReason || '本期额度未返回' }}
      </template>
    </p>
    <BaseButton class="min-h-11 w-full whitespace-normal break-words" :variant="item.canBuy ? 'primary' : 'outline'" :disabled="disabled || !item.canBuy" @click="emit('buy', item)">
      {{ label }}
    </BaseButton>
  </article>
</template>
