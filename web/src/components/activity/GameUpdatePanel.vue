<script setup lang="ts">
import type { WishPhase } from '@/utils/snowy-wish'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ConfirmModal from '@/components/ConfirmModal.vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import { useActivityStore } from '@/stores/activity'
import { newOperationId } from '@/utils/commerce-quantity'
import { wishEnd, wishMainEnd, wishPhase, wishStart } from '@/utils/snowy-wish'

const props = defineProps<{ accountId: string, openGuardDog?: boolean }>()
const emit = defineEmits<{
  wishPhase: [phase: WishPhase | '']
  openSnow: []
}>()
const store = useActivityStore()
const expanded = ref(false)
const query = ref('')
const seriesId = ref('')
const star = ref(1)
const selectedId = ref<number | null>(null)
const number = (value: unknown) => value == null || !Number.isFinite(Number(value)) ? '未知' : Number(value).toLocaleString()
const time = (value: unknown) => value == null || !(Number(value) > 0) ? '未读取' : new Date(Number(value)).toLocaleString()
interface WishItem { itemId: number, name: string, count: number }
interface WishQuote extends WishItem { id: number, price: number, currency: string, starDustQuote: boolean, mainPeriodOnly: boolean }
interface WishSummary {
  readAt: number
  startsAt: number
  mainEndsAt: number
  exchangeEndsAt: number
  exchangeQuotes: WishQuote[] | null
  shareMilestones: { threshold: number, rewards: WishItem[] }[] | null
}
interface PersonalWish extends WishSummary {
  currentScore?: number | null
  nextThreshold?: number | null
  starDust: string | null
  tickets?: string | null
}
// Allow an explicit read before the background monitor has its first snapshot.
const wishClock = ref(Date.now())
const wishWindow = computed(() => wishClock.value >= wishStart && wishClock.value < wishEnd)
const personalWish = computed<PersonalWish | undefined>(() => {
  const state = store.updateReads.wish?.data
  return state?.available === true && state.startsAt === wishStart && state.mainEndsAt === wishMainEnd
    && state.exchangeEndsAt === wishEnd
    ? state
    : undefined
})
const wishSummary = computed<WishSummary | undefined>(() => personalWish.value ?? store.updateReads.evidence.data?.snowyWish)
const snowyWish = computed(() => {
  const wish = wishSummary.value
  return wish && wishClock.value >= wish.startsAt && wishClock.value < wish.exchangeEndsAt ? wish : undefined
})
const wishMain = computed(() => !!snowyWish.value && wishClock.value < snowyWish.value.mainEndsAt)
const wishQuotes = computed(() => snowyWish.value?.exchangeQuotes?.filter(row => wishMain.value || !row.mainPeriodOnly))
const starDustQuotes = computed(() => wishQuotes.value?.filter(row => row.starDustQuote) || [])
const otherWishQuotes = computed(() => wishQuotes.value?.filter(row => !row.starDustQuote) || [])
const wishTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})
let wishTimer: ReturnType<typeof setTimeout> | undefined
function scheduleWishBoundary() {
  clearTimeout(wishTimer)
  wishClock.value = Date.now()
  emit('wishPhase', wishPhase(wishClock.value))
  const next = [wishStart, wishMainEnd, wishEnd].find(at => at > wishClock.value)
  if (next !== undefined)
    wishTimer = setTimeout(scheduleWishBoundary, Math.min(next - wishClock.value, 2_147_483_647))
}
async function openWish() {
  scheduleWishBoundary()
  if (!wishWindow.value)
    return
  expanded.value = true
  await store.loadUpdate('wish', props.accountId)
  wishClock.value = Date.now()
}
function refreshWishOnReturn() {
  if (globalThis.document?.visibilityState === 'visible')
    scheduleWishBoundary()
}
onMounted(() => {
  scheduleWishBoundary()
  globalThis.document?.addEventListener?.('visibilitychange', refreshWishOnReturn)
})
const catalog = computed(() => store.updateReads.catalog.data)
const dog = computed(() => store.updateReads.dog.data)
const dogSection = ref<HTMLElement | null>(null)
async function openDog() {
  expanded.value = true
  await nextTick()
  dogSection.value?.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
  await store.loadUpdate('dog', props.accountId)
}
watch(() => [props.openGuardDog, props.accountId] as const, ([open, account]) => {
  if (open && account)
    void openDog()
}, { immediate: true })
const feeding = ref<{ account: string, itemId: number, name: string, quoteFingerprint: string, operationId: string } | null>(null)
let feedingTrigger: HTMLElement | null = null
function prepareFeeding(food: any, event: MouseEvent) {
  if (!food.canFeed || store.updateReads.dog.loading)
    return
  feedingTrigger = event.currentTarget as HTMLElement
  feeding.value = { account: props.accountId, itemId: food.id, name: food.name, quoteFingerprint: food.quoteFingerprint, operationId: newOperationId() }
}
function closeFeeding() {
  feeding.value = null
  nextTick(() => feedingTrigger?.focus())
}
async function executeFeeding() {
  const selected = feeding.value
  closeFeeding()
  if (selected?.account === props.accountId)
    await store.feedDog(selected.account, { itemId: selected.itemId, count: 1, quoteFingerprint: selected.quoteFingerprint, operationId: selected.operationId })
}
watch(() => props.accountId, () => {
  feeding.value = null
})
function duration(seconds: unknown) {
  const n = Number(seconds)
  if (!Number.isSafeInteger(n) || n < 0)
    return '未知'
  return `${Math.floor(n / 86400)} 天 ${Math.floor(n % 86400 / 3600)} 小时`
}
const collections = computed(() => store.updateReads.collections.data)
const exactCount = (value: unknown) => typeof value === 'string' && /^\d+$/.test(value) ? BigInt(value).toLocaleString() : '未知'
const entries = computed(() => (catalog.value?.series || []).flatMap((group: any) => (group.items || []).map((item: any) => ({ ...item, group }))))
const filtered = computed(() => entries.value.filter((item: any) => (!seriesId.value || String(item.group.id) === seriesId.value) && item.name.includes(query.value.trim())))
const selected = computed(() => entries.value.find((item: any) => item.id === selectedId.value))
const materials = computed(() => {
  const raw = selected.value?.group?.stars?.find((row: any) => row.level === Number(star.value))?.materials
  if (typeof raw !== 'string')
    return '材料配置未知'
  return raw.split(';').filter(Boolean).map((part) => {
    const [id, count] = part.split(':')
    return `${id === '0' ? '同款藏品' : id === '1001' ? '金币' : `材料 ${id}`} × ${number(count)}`
  }).join('，')
})
const score = computed(() => catalog.value?.scores?.find((row: any) => row.star === Number(star.value))?.scores?.[Number(selected.value?.group?.rarity) - 1])
const labels: Record<string, string> = { announcements: '官方公告', emails: '两类邮箱', solarCalendar: '节令日历', tasks: '任务', illustrated: '图鉴', mall: '免费商城', clientVersion: '连接版本' }
const status = (value: string) => ({ ok: '读取成功', partial: '部分读取失败', error: '读取失败' }[value] || '未确认')
async function open() {
  expanded.value = !expanded.value
  if (expanded.value)
    await Promise.allSettled((['evidence', 'emails', 'catalog'] as const).filter(key => !store.updateReads[key].data).map(key => store.loadUpdate(key, props.accountId)))
}
onBeforeUnmount(() => {
  clearTimeout(wishTimer)
  globalThis.document?.removeEventListener?.('visibilitychange', refreshWishOnReturn)
  store.cancelUpdateReads()
})
</script>

<template>
  <section class="update-card" aria-label="游戏更新与邮箱">
    <div class="update-heading">
      <div><h2>游戏更新与邮箱</h2><p>查看采集时间、邮件、守卫犬与珍藏室。</p></div>
      <div class="flex flex-wrap gap-2">
        <BaseButton v-if="wishWindow" variant="secondary" :disabled="!accountId" :loading="store.updateReads.wish?.loading" @click="openWish">
          {{ wishClock < wishMainEnd ? '读取雪乡进度' : '读取雪乡报价' }}
        </BaseButton>
        <BaseButton variant="primary" :disabled="!accountId" @click="openDog">
          守卫犬与喂食
        </BaseButton>
        <BaseButton variant="secondary" :disabled="!accountId" :aria-expanded="expanded" @click="open">
          {{ expanded ? '收起更新与邮箱' : '查看更新与邮箱' }}
        </BaseButton>
      </div>
    </div>
    <div v-if="expanded" class="update-sections">
      <section aria-label="今日动态">
        <h3>今日动态</h3>
        <BaseButton variant="secondary" :loading="store.updateReads.evidence.loading" @click="store.loadUpdate('evidence', accountId)">
          刷新今日动态
        </BaseButton>
        <p v-if="store.updateReads.evidence.error" role="alert">
          {{ store.updateReads.evidence.error }}（保留上次成功快照）
        </p>
        <p>采集：{{ time(store.updateReads.evidence.data?.collectedAt) }}。缓存状态有时效，不代表此刻没有新奖励。</p>
        <ul v-if="store.updateReads.evidence.data">
          <li v-for="(source, key) in store.updateReads.evidence.data.sources" :key="key">
            {{ labels[String(key)] || '已审入口' }}：{{ status(source.status) }} · {{ time(source.fetchedAt) }}<span v-if="String(key) === 'clientVersion' && source.status === 'ok'"> · 已核 {{ source.latestVersion }} / 配置 {{ source.configuredVersion }} / 连接 {{ source.currentVersion }} · {{ source.synchronized && !source.outdated ? '已同步' : '需要核对更新' }}</span><span v-if="Number.isInteger(source.claimable)"> · 可领/可答 {{ number(source.claimable) }} 项</span>
          </li>
        </ul>
        <p v-if="wishWindow && store.updateReads.wish?.error" role="alert">
          雪乡进度读取失败，请稍后重试。
        </p>
        <p v-else-if="wishWindow && store.updateReads.wish?.data?.available === false">
          本次未读取到当前账号的雪乡活动，稍后可重新读取。
        </p>
        <div v-if="snowyWish" aria-label="雪乡围炉">
          <h4>雪乡围炉</h4>
          <template v-if="personalWish">
            <p v-if="wishMain">
              本账号福气值 {{ personalWish.currentScore ?? '未知' }}<span v-if="personalWish.nextThreshold != null && personalWish.currentScore != null">，距 {{ personalWish.nextThreshold }} 档还差 {{ personalWish.nextThreshold - personalWish.currentScore }}</span>
            </p>
            <p>背包总数（含锁定） · 星尘 {{ exactCount(personalWish.starDust) }}<span v-if="wishMain"> · 祈愿券 {{ exactCount(personalWish.tickets) }}</span></p>
            <p>读取于北京时间 {{ wishTime.format(personalWish.readAt) }}，一分钟内复用同次结果。</p>
          </template>
          <p v-if="wishMain">
            活动主期截止至北京时间 1 月 11 日 00:00。4 品及以上作物有机会变成三种冰雕之一，产量变为 4 倍。
            收获一株雪乡变异作物可得 1 张祈愿券，每日最多 10 张。单抽消耗 10 张，十连消耗 100 张。
          </p>
          <p v-else>
            活动主期已结束，当前为兑换延长期。
          </p>
          <p>星尘兑换截止至北京时间 1 月 14 日 00:00。活动结束后，已达标但尚未领取的福气值奖励由游戏邮件补发。</p>
          <a href="#snowy-wish" class="text-primary-600 underline" @click="emit('openSnow')">
            {{ wishMain ? '前往雪乡祈愿，查看可领奖励、分享、祈愿和兑换' : '前往雪乡查看星尘兑换' }}
          </a>
          <p v-if="!personalWish">
            以下为北京时间 {{ wishTime.format(snowyWish.readAt) }} 读取的公共配置。可在上方单独读取当前账号的雪乡活动。
          </p>
          <div v-if="wishMain">
            <h5>分享福气值奖励</h5>
            <p v-if="snowyWish.shareMilestones == null">
              尚未读取到分享档位配置。
            </p>
            <p v-else-if="snowyWish.shareMilestones.length === 0">
              本次配置返回 0 个分享档位。
            </p>
            <ul v-else>
              <li v-for="tier in snowyWish.shareMilestones" :key="tier.threshold">
                福气值 {{ tier.threshold }}：{{ tier.rewards.map(item => `${item.name} × ${item.count}`).join('、') }}
              </li>
            </ul>
          </div>
          <h5>兑换报价</h5>
          <p v-if="snowyWish.exchangeQuotes == null">
            尚未读取到兑换报价。
          </p>
          <p v-else-if="snowyWish.exchangeQuotes.length === 0">
            本次配置返回 0 条报价。
          </p>
          <p v-else-if="!wishQuotes?.length">
            本阶段未显示兑换报价。
          </p>
          <ul v-if="starDustQuotes.length">
            <li v-for="row in starDustQuotes" :key="row.id">
              {{ row.name }} × {{ row.count }} · {{ row.price }} {{ row.currency }}
            </li>
          </ul>
          <template v-if="otherWishQuotes.length">
            <p>其他条目的兑换规则待确认，请在游戏内核对。</p>
            <ul>
              <li v-for="row in otherWishQuotes" :key="row.id">
                {{ row.name }} × {{ row.count }} · {{ row.price }} {{ row.currency }}
              </li>
            </ul>
          </template>
        </div>
        <p class="update-muted">
          设置和官方全部红点界面尚未取得当前证据；下方可手动读取当前账号的守卫犬与珍藏室状态。
        </p>
      </section>
      <section aria-label="只读邮箱">
        <h3>只读邮箱</h3>
        <BaseButton variant="secondary" :loading="store.updateReads.emails.loading" @click="store.loadUpdate('emails', accountId)">
          刷新邮箱
        </BaseButton>
        <p v-if="store.updateReads.emails.error" role="alert">
          {{ store.updateReads.emails.error }}（保留上次成功快照）
        </p>
        <p>列表不含邮件正文与附件明细，刷新不会领取奖励。</p>
        <div v-for="box in [1, 2]" :key="box" class="update-row">
          <strong>{{ box === 1 ? '系统邮箱' : '玩家邮箱' }}</strong>
          <span v-if="store.updateReads.emails.data?.boxes?.[box]?.ok">共 {{ number(store.updateReads.emails.data.boxes[box].total) }} 封 · 可领 {{ number(store.updateReads.emails.data.boxes[box].claimable) }} 封 · {{ time(store.updateReads.emails.data.boxes[box].fetchedAt) }}<template v-if="store.updateReads.emails.data.boxes[box].pending"> · {{ store.updateReads.emails.data.boxes[box].pending }} 封待核对领取回执</template></span>
          <span v-else>{{ store.updateReads.emails.data?.boxes?.[box]?.errorClass === 'claim_busy' ? '自动领奖进行中，请稍后刷新；本次数量未知' : store.updateReads.emails.data ? '本箱读取失败，数量未知' : (store.updateReads.emails.loading ? '正在查询邮箱…' : '点击刷新邮箱') }}</span>
        </div>
      </section>
      <section ref="dogSection" aria-label="守卫犬状态与喂食">
        <h3>守卫犬</h3>
        <BaseButton variant="secondary" :loading="store.updateReads.dog.loading" @click="store.loadUpdate('dog', accountId)">
          读取守卫犬状态
        </BaseButton>
        <p v-if="store.updateReads.dog.error" role="alert">
          {{ store.updateReads.dog.error }}（上次成功结果不会清空）
        </p>
        <template v-if="dog">
          <p>{{ dog.currentDogName }} · 采集：{{ time(dog.fetchedAt) }} · 待领技能礼包 {{ exactCount(dog.pendingGiftCountDec) }} 份</p>
          <p v-if="dog.protectionKnown" class="my-2 text-sm font-medium">
            护卫剩余 {{ duration(dog.protectionSeconds) }} · 容量 {{ duration(dog.capacitySeconds) }}
          </p>
          <ul v-if="dog.foodInventoryKnown" class="grid my-3 gap-2 sm:grid-cols-3">
            <li v-for="food in dog.foods" :key="food.id" class="flex items-center justify-between gap-2 border border-slate-200 rounded-lg p-3 dark:border-slate-700">
              <span>{{ food.name }}<strong class="ml-1">{{ exactCount(food.countDec) }}</strong></span>
              <BaseButton size="sm" :disabled="!food.canFeed || store.updateReads.dog.loading" :title="food.canFeed ? '消耗 1 份现有狗粮' : '库存不足、容量不足或当前不可投喂'" @click="prepareFeeding(food, $event)">
                喂 1 份
              </BaseButton>
            </li>
          </ul>
          <p v-else>
            {{ dog.inventoryError || '狗粮库存未知' }}
          </p>
          <p class="update-muted">
            {{ dog.feedingReason }}
          </p>
        </template>
        <p v-else>
          手动读取当前所选账号；不会自动投喂或领取奖励。
        </p>
      </section>
      <section aria-label="珍藏室只读状态">
        <h3>珍藏室持有状态</h3>
        <BaseButton variant="secondary" :loading="store.updateReads.collections.loading" @click="store.loadUpdate('collections', accountId)">
          读取珍藏室状态
        </BaseButton>
        <p v-if="store.updateReads.collections.error" role="alert">
          {{ store.updateReads.collections.error }}（上次成功结果不会清空）
        </p>
        <template v-if="collections">
          <p>采集：{{ time(collections.fetchedAt) }} · 当前评分 {{ number(collections.currentScore) }} · 已领奖励评分 {{ number(collections.claimedScore) }}</p>
          <p v-if="!collections.items.length">
            当前返回的珍藏室没有藏品条目。
          </p>
          <ul>
            <li v-for="item in collections.items" :key="item.id">
              {{ item.name }} · {{ item.star > 0 ? `${item.star} 星` : '未激活' }} · 持有 {{ exactCount(item.ownedCountDec) }}
            </li>
          </ul>
          <ul>
            <li v-for="slot in collections.displays" :key="slot.slotType">
              展台 {{ slot.slotType }}：{{ slot.name }}
            </li>
          </ul>
        </template>
        <p v-else>
          尚未读取当前账号的持有、星级与展台状态。
        </p>
        <p class="update-muted">
          仅手动查询；激活、升星、评分领奖与摆放请在游戏内完成。
        </p>
      </section>
      <section aria-label="本地藏品目录">
        <h3>本地藏品目录</h3>
        <p>125 级解锁，最多 5 星。本区只查阅配置；当前账号的持有、星级和展台请在上方手动读取。</p>
        <BaseButton variant="secondary" :loading="store.updateReads.catalog.loading" @click="store.loadUpdate('catalog', accountId)">
          刷新本地目录
        </BaseButton>
        <p v-if="store.updateReads.catalog.error" role="alert">
          {{ store.updateReads.catalog.error }}
        </p>
        <div class="update-fields">
          <label>搜索藏品<input v-model="query" aria-label="搜索藏品" placeholder="输入名称"></label>
          <label>藏品系列<select v-model="seriesId" aria-label="藏品系列"><option value="">全部系列</option><option v-for="group in catalog?.series || []" :key="group.id" :value="String(group.id)">{{ group.name }}</option></select></label>
        </div>
        <p v-if="catalog && !filtered.length">
          没有匹配的藏品
        </p>
        <div class="update-items">
          <BaseButton v-for="item in filtered" :key="item.id" variant="secondary" :aria-pressed="selectedId === item.id" @click="selectedId = item.id">
            <img v-if="item.image" :src="item.image" alt="" class="mr-2 h-8 w-8 object-contain">{{ item.name }} · {{ item.group.name }}
          </BaseButton>
        </div>
        <div v-if="selected" class="update-detail" aria-label="藏品材料详情">
          <h4>{{ selected.name }}</h4><p>{{ selected.description }}</p>
          <label>查看星级<select v-model="star" aria-label="查看星级"><option v-for="level in [1, 2, 3, 4, 5]" :key="level" :value="level">{{ level }} 星</option></select></label>
          <p>本级所需：{{ materials }}。配置评分：{{ number(score) }}。</p>
          <p class="update-muted">
            {{ selected.imageStatus }}；激活、升星、摆放与药水使用请在游戏内完成。
          </p>
        </div>
        <details v-if="catalog">
          <summary>评分奖励配置（不代表已领取）</summary><ul>
            <li v-for="row in catalog.milestones || []" :key="row.level">
              {{ number(row.score) }} 分：<span v-for="buff in row.buffs || []" :key="buff.name">{{ buff.name === '节省10%肥料' ? `${number(Number(buff.value) / 100)}%概率节省10%肥料` : `${buff.name} +${number(Number(buff.value) / 100)}%` }} </span><span v-if="!row.buffs?.length">奖励以当前官方状态为准</span>
            </li>
          </ul>
        </details>
        <p v-if="catalog" class="update-muted">
          来源：{{ catalog.source.alias }} · 定版配置；已读取的配置不代表已取得当前账号状态。
        </p>
      </section>
      <details v-if="catalog">
        <summary>本次更新作物与核对边界</summary><ul>
          <li v-for="crop in catalog.crops" :key="crop.seedId">
            {{ crop.level }} 级 · {{ crop.name }} · {{ crop.size }} 格 · {{ crop.imageStatus }}
          </li>
        </ul><p v-for="gap in catalog.evidenceGaps" :key="gap">
          {{ gap }}
        </p>
      </details>
    </div>
  </section>
  <ConfirmModal :show="!!feeding" title="确认投喂狗粮" :message="`将消耗 1 份${feeding?.name || '狗粮'}。只投喂一次，不购买狗粮；结果未知时停止，不自动重试。`" @confirm="executeFeeding" @close="closeFeeding" @cancel="closeFeeding" />
</template>

<style scoped>
.update-card {
  min-width: 0;
  padding: 1rem;
  border: 1px solid #cbd5e1;
  border-radius: 1rem;
  background: #fff;
  color: #1e293b;
  overflow-wrap: anywhere;
}
.update-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.75rem;
}
h2,
h3,
h4 {
  font-weight: 700;
  margin-bottom: 0.5rem;
}
p,
li {
  font-size: 0.875rem;
  line-height: 1.7;
}
.update-muted {
  color: #64748b;
}
.update-sections {
  display: grid;
  gap: 1.5rem;
  margin-top: 1.25rem;
}
.update-sections section {
  min-width: 0;
  border-top: 1px solid #e2e8f0;
  padding-top: 1rem;
}
.update-fields,
.update-items {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 13rem), 1fr));
  gap: 0.75rem;
  margin: 0.75rem 0;
}
label {
  display: grid;
  gap: 0.3rem;
  min-width: 0;
  font-size: 0.875rem;
}
input,
select {
  width: 100%;
  min-width: 0;
  max-width: 100%;
  padding: 0.6rem;
  border: 1px solid #94a3b8;
  border-radius: 0.5rem;
  background: inherit;
  color: inherit;
}
.update-items :deep(button) {
  min-height: 44px;
  white-space: normal;
  text-align: start;
}
.update-row {
  display: grid;
  gap: 0.25rem;
  padding: 0.5rem 0;
}
.update-detail {
  padding: 1rem;
  border-radius: 0.75rem;
  background: #f1f5f9;
}
:global(.dark .update-card) {
  background: #0f172a;
  color: #e2e8f0;
  border-color: #475569;
}
:global(.dark .update-detail) {
  background: #1e293b;
}
:global(.dark .update-muted) {
  color: #cbd5e1;
}
</style>
