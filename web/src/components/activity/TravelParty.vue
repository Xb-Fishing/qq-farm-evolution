<script setup lang="ts">
import { computed, ref } from 'vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import { formatDuration } from '@/utils/duration'

export interface TravelOffer {
  name: string
  count: number
  available: boolean
  reason?: string
  supply?: string
  topUp?: { stamp: string, foodId: number, name: string, stock: number, count: number, price: number, cost: number, remaining: number }
  ends: number
  ref: string
}
export interface TravelContact {
  key: string
  name: string
  stateName: string
  available: boolean
  level: number
  ref: string
}
export interface TravelPartyState {
  friends: TravelContact[]
  incoming: TravelOffer[]
  phase: 'open' | 'waiting' | 'closed' | 'together' | 'checking'
  quiet: boolean
  pending: boolean
  failed: boolean
  until: number
  source?: 'auto' | 'manual'
  retryAt?: number
  reason?: string
  result?: { message: string, source?: 'auto' | 'manual' }
  joinResult?: { message: string, source?: 'auto' | 'manual' }
}
const props = defineProps<{
  info: TravelPartyState
  now: number
  companions: string[]
  busy: boolean
}>()
const emit = defineEmits<{ invite: [person: TravelContact], join: [person: TravelOffer], supply: [person: TravelOffer], settings: [] }>()
const search = ref('')
const availableOnly = ref(false)
const visible = ref(12)
const ready = computed(() => props.info.friends.filter(row => row.available).length)
const people = computed(() => props.info.friends.filter(row => (!availableOnly.value || row.available) && row.name.includes(search.value.trim())))
const timeLeft = computed(() => Math.max(0, props.info.until - props.now))
const headline = computed(() => {
  if (props.info.quiet)
    return '好友免打扰时段'
  if (props.companions.length)
    return `正在和 ${props.companions.join('、')} 同游`
  if (props.info.phase === 'checking')
    return '正在核对邀请，暂不重发'
  if (props.info.phase === 'waiting' || props.info.pending)
    return '邀请已发出，等待好友回应'
  if (props.info.phase === 'open' && timeLeft.value > 15)
    return `还可邀请 ${formatDuration(timeLeft.value)}`
  if (props.info.incoming.some(offer => offer.ends > props.now + 15))
    return '有好友邀请你同游'
  return '等待下一次同游'
})
</script>

<template>
  <section aria-label="好友同游" class="text-sm space-y-4">
    <header class="flex flex-wrap items-center gap-3 rounded-2xl bg-emerald-50 p-4 text-emerald-950 dark:bg-emerald-950/50 dark:text-emerald-50">
      <span class="i-carbon-user-multiple text-3xl" aria-hidden="true" />
      <div class="min-w-0 flex-1 basis-40">
        <h3 class="break-words text-base font-bold">
          {{ headline }}
        </h3>
        <p class="mt-1 text-xs leading-relaxed opacity-85">
          {{ info.quiet ? '恢复后再读取好友和邀请。' : '可在启程后 1 小时内邀请。接受邀请会带上行囊直接出发。' }}
        </p>
      </div>
      <BaseButton variant="outline" :disabled="busy" @click="emit('settings')">
        设置自动同游
      </BaseButton>
    </header>
    <div v-if="info.result || info.joinResult || info.reason || info.source" class="text-xs space-y-1" aria-live="polite">
      <p v-if="info.result">
        <span v-if="info.result.source">{{ info.result.source === 'auto' ? '自动' : '手动' }} · </span>{{ info.result.message }}
      </p>
      <p v-else-if="info.source">
        {{ info.source === 'auto' ? '自动邀请' : '手动邀请' }}
      </p>
      <p v-if="info.reason && info.reason !== info.result?.message">
        {{ info.reason }}<span v-if="info.retryAt && info.retryAt < info.until && info.retryAt > now"> · {{ formatDuration(info.retryAt - now) }}后重查</span>
      </p>
      <p v-if="info.joinResult">
        <span v-if="info.joinResult.source">{{ info.joinResult.source === 'auto' ? '自动' : '手动' }} · </span>{{ info.joinResult.message }}
      </p>
    </div>
    <template v-if="!info.quiet">
      <section aria-label="收到的邀请">
        <h3 class="mb-2 font-bold">
          收到的邀请 <span class="text-emerald-700 dark:text-emerald-300">{{ info.incoming.length }}</span>
        </h3>
        <p v-if="info.failed" class="text-amber-700 dark:text-amber-300">
          未能读取邀请，请稍后刷新。
        </p>
        <p v-else-if="!info.incoming.length" class="text-slate-500 dark:text-slate-300">
          暂无有效邀请。
        </p>
        <div v-for="offer in info.incoming" :key="offer.ref" class="mb-2 flex flex-wrap items-center gap-3 rounded-xl bg-amber-50 p-3 dark:bg-amber-900/20">
          <div class="min-w-0 flex-1 basis-40">
            <h4 class="break-words font-bold">
              {{ offer.name }}
            </h4>
            <p class="mt-1 text-xs">
              食物 × {{ offer.count }} · {{ offer.ends > now + 15 ? `剩余 ${formatDuration(offer.ends - now)}` : '已到截止时间' }}
            </p>
            <p v-if="!offer.available" class="mt-1 text-xs">
              {{ offer.reason || '需要空闲宠物、足量食物并完成上一趟行程。' }}
              <span v-if="offer.supply"> · {{ offer.supply }}</span>
            </p>
            <p v-if="offer.topUp" class="mt-1 text-xs">
              {{ offer.topUp.name }}已有 {{ offer.topUp.stock }} 份，还差 {{ offer.topUp.count }} 份。补足后再接受邀请。
            </p>
          </div>
          <BaseButton v-if="offer.topUp" variant="outline" :disabled="busy || offer.ends <= now + 15" @click="emit('supply', offer)">
            补足行囊 · {{ offer.topUp.cost.toLocaleString('zh-CN') }} 金币
          </BaseButton>
          <BaseButton v-else :disabled="busy || !offer.available || offer.ends <= now + 15" @click="emit('join', offer)">
            接受并出发
          </BaseButton>
        </div>
      </section>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h3 class="font-bold">
          好友 {{ info.friends.length }}
        </h3>
        <button type="button" :aria-pressed="availableOnly" class="rounded-lg bg-slate-100 px-3 text-xs dark:bg-slate-700" @click="availableOnly = !availableOnly">
          {{ availableOnly ? '查看全部好友' : `仅看可邀请 · ${ready}` }}
        </button>
      </div>
      <input v-if="info.friends.length > 6" v-model="search" type="search" aria-label="搜索同游好友" placeholder="按好友名称查找" class="w-full border border-slate-200 rounded-xl bg-transparent p-3 dark:border-slate-600">
      <p v-if="!people.length" class="text-slate-500 dark:text-slate-300">
        暂无符合条件的好友。
      </p>
      <ul v-else class="grid gap-2 md:grid-cols-2">
        <li v-for="person in people.slice(0, visible)" :key="person.ref" class="min-w-0 flex items-center gap-3 border border-slate-200 rounded-xl p-3 dark:border-slate-600">
          <span class="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-teal-50 text-teal-800 font-bold dark:bg-teal-950 dark:text-teal-200">{{ Array.from(person.name)[0] }}</span>
          <div class="min-w-0 flex-1">
            <p class="break-words font-semibold">
              {{ person.name }}
            </p>
            <span class="text-xs text-slate-500 dark:text-slate-300">{{ person.level ? `Lv.${person.level} · ` : '' }}{{ person.stateName }}</span>
          </div>
          <BaseButton v-if="person.available && timeLeft > 15" variant="outline" :disabled="busy" @click="emit('invite', person)">
            邀请
          </BaseButton>
        </li>
      </ul>
      <BaseButton v-if="people.length > visible" variant="outline" @click="visible += 24">
        查看更多好友
      </BaseButton>
    </template>
  </section>
</template>
