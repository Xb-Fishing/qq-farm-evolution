<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{
  dailyGifts: any
}>()

const GIFT_ICONS: Record<string, string> = {
  task_claim: 'i-carbon-task-complete',
  email_rewards: 'i-carbon-email',
  mall_free_gifts: 'i-carbon-shopping-bag',
  daily_share: 'i-carbon-share',
  vip_daily_gift: 'i-carbon-star',
  month_card_gift: 'i-carbon-calendar',
}

function getGiftIcon(key: string) {
  return GIFT_ICONS[key] || 'i-carbon-gift'
}

const hasDailyData = computed(() => !!props.dailyGifts)
const gifts = computed(() => props.dailyGifts?.gifts || [])

function formatTime(timestamp: number) {
  if (!timestamp)
    return '未领取'
  const d = new Date(timestamp)
  return `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`
}

function getGiftStatusText(gift: any) {
  if (!gift)
    return '未知'
  if (gift.key === 'vip_daily_gift' && gift.hasGift === false)
    return '未开通'
  if (gift.key === 'month_card_gift' && gift.hasCard === false)
    return '未开通'
  if (gift.key === 'mall_free_gifts' && gift.adRequired) {
    if (gift.doneToday)
      return '自动项已完成'
    if (gift.adManualOnly)
      return '需在游戏内领取'
  }
  if (gift.doneToday)
    return '今日已完成'
  if (gift.enabled)
    return '等待执行'
  return '未开启'
}

function formatGiftSubText(gift: any) {
  if (!gift)
    return ''
  if (gift.key === 'vip_daily_gift' && gift.hasGift === false)
    return '未开通QQ会员或无每日礼包'
  if (gift.key === 'month_card_gift' && gift.hasCard === false)
    return '未购买月卡或已过期'
  if (gift.key === 'mall_free_gifts' && gift.adManualOnly && !gift.doneToday)
    return ''
  const ts = Number(gift.lastAt || 0)
  if (!ts)
    return ''
  if (gift.doneToday)
    return `完成时间 ${formatTime(ts)}`
  if (gift.enabled)
    return `上次执行 ${formatTime(ts)}`
  return `上次检测 ${formatTime(ts)}`
}

function formatGiftProgress(gift: any) {
  if (!gift)
    return ''
  const total = Number(gift.totalCount || 0)
  const reportedCurrent = Number(gift.completedCount || 0)
  if (!total)
    return ''
  // A completed status and an incomplete fraction must never be shown together.
  const current = gift.doneToday ? Math.max(reportedCurrent, total) : reportedCurrent
  return `进度：${current}/${total}`
}
</script>

<template>
  <div class="flex flex-col gap-4">
    <!-- Daily Gifts Grid -->
    <div class="rounded-lg bg-white p-4 shadow dark:bg-gray-800">
      <h3 class="mb-3 flex items-center gap-2 font-medium">
        <div class="i-carbon-gift text-pink-500" />
        <span>每日礼包 & 任务</span>
      </h3>

      <div
        v-if="!hasDailyData"
        class="rounded-lg bg-gray-50 p-6 text-center text-sm text-gray-500 dark:bg-gray-900/40 dark:text-gray-400"
      >
        请登录账号后查看
      </div>
      <div
        v-else-if="!gifts.length"
        class="rounded-lg bg-gray-50 p-6 text-center text-sm text-gray-500 dark:bg-gray-900/40 dark:text-gray-400"
      >
        暂无每日礼包与任务数据
      </div>
      <div v-else class="grid grid-cols-2 gap-3 2xl:grid-cols-3 sm:grid-cols-3 2xl:gap-4">
        <div
          v-for="gift in gifts"
          :key="gift.key"
          class="min-w-0 flex flex-col justify-between border border-gray-100 rounded-lg p-3 dark:border-gray-700 2xl:p-4"
        >
          <div class="mb-2 flex items-center gap-2">
            <div
              class="h-7 w-7 flex flex-shrink-0 items-center justify-center rounded-md 2xl:h-8 2xl:w-8"
              :class="gift.doneToday ? 'bg-green-100 dark:bg-green-900/30' : (gift.enabled ? 'bg-blue-100 dark:bg-blue-900/30' : 'bg-gray-100 dark:bg-gray-700')"
            >
              <div
                class="text-base 2xl:text-lg"
                :class="[getGiftIcon(gift.key), gift.doneToday ? 'text-green-800 dark:text-green-300' : (gift.enabled ? 'text-blue-800 dark:text-blue-300' : 'text-gray-600 dark:text-gray-300')]"
              />
            </div>
            <span class="text-sm text-gray-700 font-medium leading-tight 2xl:text-base dark:text-gray-300">
              {{ gift.label }}
            </span>
          </div>

          <div class="flex flex-wrap items-end justify-between gap-1">
            <span
              class="text-xs 2xl:text-sm"
              :class="gift.doneToday ? 'text-green-800 dark:text-green-300' : (gift.enabled ? 'text-blue-800 dark:text-blue-300' : 'text-gray-600 dark:text-gray-300')"
            >
              {{ getGiftStatusText(gift) }}
            </span>

            <div class="flex flex-col items-end">
              <span v-if="formatGiftProgress(gift)" class="text-xs text-gray-600 font-bold 2xl:text-sm dark:text-gray-300">
                {{ formatGiftProgress(gift) }}
              </span>
              <span
                v-if="formatGiftSubText(gift)"
                class="mt-0.5 text-xs text-gray-600 tabular-nums dark:text-gray-300"
              >
                {{ formatGiftSubText(gift) }}
              </span>
            </div>
          </div>
          <p v-if="gift.key === 'mall_free_gifts' && gift.adRequired" class="mt-2 flex items-start gap-1 rounded-lg bg-amber-50 p-2 text-xs text-amber-900 leading-5 dark:bg-amber-500/10 dark:text-amber-200">
            <span class="i-carbon-video mt-0.5 shrink-0 text-base" aria-hidden="true" />
            广告礼包请在游戏内观看广告并领取
          </p>
        </div>
      </div>
    </div>
  </div>
</template>
