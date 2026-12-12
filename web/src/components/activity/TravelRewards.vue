<script setup lang="ts">
import { computed } from 'vue'
import BaseButton from '@/components/ui/BaseButton.vue'

interface Tier {
  id: number
  status: 'claimed' | 'locked' | 'ready' | 'review' | 'unavailable'
  target?: number
  conditions?: { current: string, target: string, reached: boolean }[]
  freeStatus?: Tier['status']
  bonusStatus?: Tier['status'] | 'restricted'
  bonus?: { name: string, count: string, image?: string }[]
  rewards?: { name: string, count: string, image?: string }[]
}
interface Source {
  status: string
  tiers: Tier[]
}
export interface TravelProgress {
  atlas?: { id: number, name: string, visits: number | null, collected: number | null, total: number, food: number }[]
  skills?: { level: number, name: string, effect: string }[]
  keepsakes?: { id: number, name: string }[]
  nextExp?: number | null
  cities: number | null
  cards: number | null
  bookReady: number
  passReady: number
  album?: Source
  pass?: Source & { unlocked?: boolean, bonusReady?: number, starts?: number, ends?: number, level: number | null, score: string | null }
}
const props = defineProps<{ progress: TravelProgress, now: number, busy: boolean, automatic: boolean }>()
const emit = defineEmits<{ claim: [kind: 'album' | 'pass'] }>()
const pass = computed(() => props.progress.pass)
const album = computed(() => props.progress.album)
function rows(value?: Tier[]) {
  return Array.isArray(value) && value.every(row => row && Number.isSafeInteger(row.id)) ? value : []
}
const tiers = computed(() => rows(pass.value?.tiers))
const milestones = computed(() => rows(album.value?.tiers))
const next = computed(() => milestones.value.find(t => t.status === 'ready'))
const active = computed(() => pass.value && pass.value.status !== 'ended' && (!pass.value.ends || props.now < pass.value.ends))
const ending = computed(() => !!pass.value?.ends && props.now >= pass.value.ends - 30)
const complete = computed(() => {
  const source = pass.value
  if (!source?.starts || !source.ends || !Number.isSafeInteger(source.starts) || !Number.isSafeInteger(source.ends)
    || source.starts > props.now || source.ends <= props.now || !tiers.value.length) {
    return false
  }
  const ready = tiers.value.filter(tier => tier.status === 'ready')
  return ready.length === props.progress.passReady && ready.every(tier => tier.rewards?.length || (pass.value?.unlocked && tier.bonusStatus === 'ready' && tier.bonus?.length))
})
const claimPass = computed(() => pass.value?.status === 'available' && !ending.value && complete.value && props.progress.passReady > 0)
const claimBook = computed(() => album.value?.status === 'available' && props.progress.bookReady > 0 && !!next.value)
const names = { restricted: '未解锁', claimed: '已领取', locked: '未达标', ready: '可领取', review: '待核对', unavailable: '暂无可领奖励' }
const reason: Record<string, string> = {
  error: '读取失败，请稍后刷新行程。',
  unlisted: '本次活动列表未下发纪行。',
  unavailable: '当前账号暂未开放或尚无领取资格。',
  upcoming: '尚未开放，到时请刷新行程。',
  review: '在核对领取状态，暂不重复提交。',
  syncing: '已领档位仍在同步，新档位将在列表更新后开放领取。',
  cooldown: '服务端暂未允许领取，稍后再核对。',
  ending: '临近结束，已停止提交。',
  starter: '领取初始行囊后可查看图册。',
}
function timeOf(seconds?: number) {
  if (!seconds || !Number.isSafeInteger(seconds))
    return ''
  return new Date(seconds * 1000).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}
</script>

<template>
  <section v-if="active || album" class="rewards" aria-label="游历奖励">
    <article v-if="active && pass" class="reward pass">
      <header>
        <h3><span aria-hidden="true" class="i-carbon-ticket" />川蜀纪行</h3>
        <span v-if="pass.level != null" class="level">Lv.{{ pass.level }}</span>
      </header>
      <p v-if="pass.starts && pass.ends" class="minor">
        <span class="whitespace-nowrap">{{ timeOf(pass.starts) }}</span> 至 <span class="whitespace-nowrap">{{ timeOf(pass.ends) }}</span><span class="whitespace-nowrap">（北京时间）</span>
      </p>
      <p v-if="pass.status === 'available' && !ending && complete" class="mt-2">
        <span v-if="pass.score != null">纪行积分 <b class="tabular-nums">{{ pass.score }}</b> · </span>
        {{ progress.passReady ? `${progress.passReady} 档${pass.bonusReady ? '已解锁' : '免费'}奖励可领` : '暂无可领取的奖励' }}
      </p>
      <p v-else class="mt-2" role="status">
        {{ ending ? reason.ending : (reason[pass.status] || '领取状态待核对') }}
      </p>
      <div v-if="claimPass" class="actions">
        <BaseButton :disabled="busy" @click="emit('claim', 'pass')">
          {{ pass.bonusReady ? '领取已解锁奖励' : '领取免费档' }}
        </BaseButton>
        <span v-if="automatic" class="minor">已开启自动领取</span>
      </div>
      <details v-if="tiers.length" class="mt-auto">
        <summary>查看 {{ tiers.length }} 个档位</summary>
        <ul aria-label="纪行各档奖励" tabindex="0">
          <li v-for="tier in tiers" :key="tier.id">
            <span class="min-w-0">
              第 {{ tier.id }} 档
              <small v-for="(goal, index) in tier.conditions" :key="index" class="mt-1 block break-all text-xs" :class="{ ready: goal.reached }">
                {{ goal.reached ? '已达标' : '进度' }} {{ goal.current }} / {{ goal.target }}
              </small>
            </span>
            <span class="min-w-0 flex flex-wrap gap-2">
              <span v-if="tier.bonus?.length && tier.rewards?.length" class="w-full text-xs">免费 · {{ names[tier.freeStatus || tier.status] }}</span>
              <span v-for="(item, i) in tier.rewards" :key="i" class="inline-flex items-center gap-1">
                <img v-if="item?.image" alt="" width="20" height="20" :src="item.image" loading="lazy">
                {{ item?.name || '未知物品' }} × {{ item?.count ?? '待核对' }}
              </span>
              <span v-if="tier.bonus?.length" class="w-full text-xs">进阶 · {{ names[tier.bonusStatus || 'restricted'] }}</span>
              <span v-for="(item, i) in tier.bonus" :key="`bonus-${i}`" class="inline-flex items-center gap-1">
                <img v-if="item?.image" alt="" width="20" height="20" :src="item.image" loading="lazy">
                {{ item?.name || '未知物品' }} × {{ item?.count ?? '待核对' }}
              </span>
            </span>
            <span :class="{ ready: tier.status === 'ready' }">{{ tier.status === 'ready' && !claimPass ? '暂停领取' : names[tier.status] || '待核对' }}</span>
          </li>
        </ul>
        <p class="minor mt-2">
          已解锁进阶的账号可一并领取相应奖励。仅领取，无需花费钻石。
        </p>
      </details>
    </article>
    <article v-if="album" class="reward book">
      <header>
        <h3><span aria-hidden="true" class="i-carbon-image" />明信片图册</h3>
        <span v-if="progress.cards != null" class="level">{{ progress.cards }} / 40</span>
      </header>
      <p v-if="album.status !== 'available'" role="status">
        {{ reason[album.status] || '图册状态待核对' }}
      </p>
      <p v-else class="minor">
        收集不同明信片，每次领取一档。
      </p>
      <ol v-if="milestones.length" aria-label="明信片收集进度">
        <li v-for="tier in milestones" :key="tier.id" :class="tier.status">
          <b>{{ tier.target }} 张</b>
          <span v-for="reward in tier.rewards" :key="reward.name">{{ reward.name }} × {{ reward.count }}</span>
          <span>{{ tier.status === 'ready' && !claimBook ? '暂停领取' : names[tier.status] || '待核对' }}</span>
        </li>
      </ol>
      <div v-if="claimBook" class="actions">
        <BaseButton :disabled="busy" @click="emit('claim', 'album')">
          领取 {{ next?.target }} 张奖励
        </BaseButton>
        <span v-if="automatic" class="minor">已开启自动领取</span>
      </div>
      <details class="mt-auto">
        <summary>收集与同游</summary>
        <p class="minor">
          在「明信片」查看缺卡、收发赠卡或用碎片解锁，在「好友同游」处理邀请。行囊里放入绣花有机会前往秘密地点。
        </p>
      </details>
    </article>
  </section>
</template>

<style scoped>
.rewards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 21rem), 1fr));
  gap: 0.875rem;
}
.rewards:has(details[open]) {
  align-items: start;
}
.reward {
  container-type: inline-size;
  --tone: #805016;
  --tint: #edb438;
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  padding: clamp(0.75rem, 2.4cqi, 1.15rem);
  border: 1px solid color-mix(in srgb, var(--tint) 34%, transparent);
  border-radius: 1rem;
  background: linear-gradient(120deg, color-mix(in srgb, var(--tint) 10%, transparent), transparent);
  font-size: 0.875rem;
  line-height: 1.5;
  min-width: 0;
}
.book {
  --tone: #086557;
  --tint: #19ac91;
}
header,
h3,
.actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}
header {
  justify-content: space-between;
}
h3 {
  font-size: 1rem;
  font-weight: 700;
}
h3 > span {
  color: var(--tone);
  font-size: 1.2rem;
}
.level,
.ready {
  color: var(--tone);
  font-weight: 700;
}
.level,
ol li.ready {
  background-color: color-mix(in srgb, var(--tint) 16%, transparent);
  border-radius: 0.6rem;
}
.level {
  padding: 0.2rem 0.65rem;
  font-variant-numeric: tabular-nums;
}
.minor,
ol {
  color: #536271;
  font-size: 0.8125rem;
}
ol {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 0.125rem;
}
ol li {
  display: grid;
  justify-items: center;
  padding: 0.5rem 0;
}
ol li.claimed {
  color: var(--tone);
}
ol li span {
  font-size: 0.75rem;
}
summary {
  color: var(--tone);
  cursor: pointer;
  padding: 0.75rem 0;
  min-height: 44px;
}
ul {
  max-height: 16rem;
  overflow-y: auto;
  padding-right: 0.3rem;
}
ul li {
  display: grid;
  grid-template-columns: minmax(5rem, 7rem) minmax(0, 1fr) minmax(3rem, auto);
  align-items: center;
  gap: 0.5rem;
  border-top: 1px solid color-mix(in srgb, var(--tint) 24%, transparent);
  padding: 0.6rem 0;
  font-size: 0.8125rem;
}
@container (max-width: 24rem) {
  ul li {
    grid-template-columns: minmax(0, 1fr) auto;
    row-gap: 0.625rem;
  }
  ul li > span:first-child {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.5rem;
    font-weight: 600;
  }
  ul li > span:nth-child(2) {
    grid-column: 1 / -1;
    grid-row: 2;
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: 0.375rem;
    align-items: center;
  }
  ul li > span:nth-child(2) > .w-full {
    grid-column: 1 / -1;
    color: var(--tone);
  }
  ul li > span:nth-child(2) > span:only-child {
    grid-column: 1 / -1;
  }
  ol {
    grid-template-columns: 1fr;
    gap: 0;
  }
  ol li {
    grid-template-columns: 3rem minmax(0, 1fr) auto;
    gap: 0.375rem;
    justify-items: start;
    align-items: center;
    border-top: 1px solid color-mix(in srgb, var(--tint) 24%, transparent);
  }
  ol li span:last-child {
    justify-self: end;
  }
}
summary:focus-visible,
ul:focus-visible {
  outline: 2px solid var(--tone);
  outline-offset: 2px;
}
:global(.dark .rewards .pass) {
  --tone: #ffcf77;
}
:global(.dark .rewards .book) {
  --tone: #77e3c9;
}
:global(.dark .rewards .minor),
:global(.dark .rewards ol) {
  color: #c4d0de;
}
</style>
