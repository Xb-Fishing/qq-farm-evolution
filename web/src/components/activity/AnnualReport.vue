<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import { useActivityStore } from '@/stores/activity'

const props = defineProps<{ accountId: string }>()
const store = useActivityStore()
const read = computed(() => store.updateReads.annual)
const start = Date.parse('2026-12-31T10:00:00+08:00')
const end = Date.parse('2027-01-08T00:00:00+08:00')
const now = ref(Date.now())
const inSeason = computed(() => now.value >= start && now.value < end)
const time = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
let timer: ReturnType<typeof setTimeout> | undefined

function syncTime() {
  clearTimeout(timer)
  now.value = Date.now()
  const next = now.value < start ? start : end
  if (now.value < next)
    timer = setTimeout(syncTime, Math.min(next - now.value, 2_147_483_647))
}
async function refresh() {
  syncTime()
  if (inSeason.value)
    await store.loadUpdate('annual', props.accountId)
  now.value = Date.now()
}
onMounted(() => {
  syncTime()
  globalThis.document?.addEventListener?.('visibilitychange', syncTime)
})
onBeforeUnmount(() => {
  clearTimeout(timer)
  globalThis.document?.removeEventListener?.('visibilitychange', syncTime)
})
</script>

<template>
  <section v-if="inSeason" class="min-w-0 border border-slate-400/30 rounded-2xl bg-white px-4 py-3 text-sm text-slate-800 dark:bg-slate-800 dark:text-slate-100" aria-label="年度报告">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <BaseButton variant="secondary" :disabled="!accountId" :loading="read?.loading" @click="refresh">
        {{ read?.data ? '刷新' : '查询' }}年度报告入口
      </BaseButton>
      <span class="text-xs">活动时间为北京时间 12 月 31 日 10:00 至 1 月 7 日 23:59</span>
    </div>
    <p v-if="read?.error" role="alert" class="mt-2">
      年度报告入口读取失败，请稍后重试。
    </p>
    <p v-else-if="read?.data?.active === false" class="mt-2">
      当前不在活动期。
    </p>
    <p v-else-if="read?.data?.active" class="mt-2 break-words leading-relaxed" aria-live="polite">
      北京时间 {{ time.format(read.data.readAt) }} ·
      <span v-if="read.data.entry === 'listed'">当前账号的活动列表已显示「年度报告」。请在小游戏内打开该入口查看个人内容。</span>
      <span v-else-if="read.data.entry === 'absent'">本次活动列表没有年度报告。</span>
      <span v-else-if="read.data.entry === 'hidden'">本次列表中，年度报告入口处于隐藏状态。</span>
      <span v-else>本次未读到完整的年度报告入口。</span>
    </p>
  </section>
</template>
