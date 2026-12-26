<script setup lang="ts">
import type { WishPhase } from '@/utils/snowy-wish'
import { computed, onBeforeUnmount, ref, shallowRef } from 'vue'
import api from '@/api'
import ConfirmModal from '@/components/ConfirmModal.vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseSwitch from '@/components/ui/BaseSwitch.vue'
import { panelTransport } from '@/composables/useGamePanel'
import { wishPhase } from '@/utils/snowy-wish'

interface Policy {
  claim: boolean
  draw: 0 | 1 | 10
  maxTickets: number
  reserveTickets: number
  exchangeId: number
  reserveDust: number
}
interface Action {
  action: 'daily' | 'milestones' | 'draw' | 'exchange' | 'share' | 'resolve'
  label: string
  enabled: boolean
  reason?: string
  count?: 1 | 10
  id?: number
  ref?: string
}
interface Offer {
  id: number
  name: string
  itemCount: number
  price: number
  limit: number | null
  bought: number | null
  available: boolean
}
interface Panel {
  phase: WishPhase | ''
  stamp: string
  revision: string
  policy: Policy
  usedTickets: number
  tickets: number | null
  starDust: number | null
  drop?: { count: number | null, limit: number | null }
  wish?: { total: number | null, daily: number | null, progress: number | null, limit: number | null }
  share?: {
    score: number | null
    dailyReward: number | null
    canDaily: boolean
    received: number | null
    limit: number | null
    links: { ref: string, claimed: number, limit: number }[]
    tiers: { id: number, threshold: number, state: number, rewards: { id: number, count: number, name: string }[] }[]
  }
  shop?: Offer[]
  actions: Action[]
  pending: string[]
  next: string
  message?: string
  shareCode?: string
  recent?: { at: number, message: string }
}
interface Confirmation {
  title: string
  message: string
  endpoint: '/action' | '/policy'
  body: object
}

const props = defineProps<{ accountId: string, phase: WishPhase }>()
const base = '/api/activity/snowy-wish'
const panel = shallowRef<Panel>()
const draft = ref<Policy>()
const confirm = shallowRef<Confirmation>()
const busy = ref(false)
const error = ref('')
const code = ref('')
const copyHint = ref('')
const tiers = ['未知', '未达标', '可领取', '已领取']
const validCode = computed(() => /^[\w-]{1,4096}$/.test(code.value.trim()))
const main = computed(() => props.phase === 'main')
const locked = computed(() => busy.value || !!confirm.value)
const formatTime = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const nextTier = computed(() => {
  const share = panel.value?.share
  if (share?.score == null)
    return
  const score = share.score
  const threshold = Math.min(...share.tiers.map(row => row.threshold).filter(n => n > score))
  return Number.isFinite(threshold) ? { threshold, remaining: threshold - score } : undefined
})
const offers = computed(() => (panel.value?.shop || []).filter(row => row.id >= 411 && row.id <= 417))
const targets = computed(() => offers.value.filter(row => row.id !== 417))
const chosen = computed(() => targets.value.find(row => row.id === draft.value?.exchangeId))
const draws = computed(() => panel.value?.actions.filter(row => row.action === 'draw' && (row.count === 1 || row.count === 10)) || [])
const claims = computed(() => panel.value?.actions.filter(row => row.action === 'daily' || row.action === 'milestones') || [])
const resolve = computed(() => panel.value?.actions.find(row => row.action === 'resolve'))
const links = computed(() => (panel.value?.share?.links || []).map(link => ({
  ...link,
  button: panel.value?.actions.find(row => row.action === 'share' && row.ref === link.ref),
})))
const shop = computed(() => offers.value.map(offer => ({
  ...offer,
  button: panel.value?.actions.find(row => row.action === 'exchange' && row.id === offer.id),
})))
const invalid = computed(() => {
  const p = draft.value
  if (!p)
    return ''
  const reserve = (value: number) => Number.isInteger(value) && value >= 0 && value <= 9999999
  if (main.value && p.draw) {
    if (!Number.isInteger(p.maxTickets) || p.maxTickets < 10 * p.draw || p.maxTickets > 3000 || p.maxTickets % 10 !== 0)
      return `每日用券上限须为 ${10 * p.draw} 至 3000 之间的 10 的倍数。`
    if (!reserve(p.reserveTickets))
      return '保留券数须为 0 至 9999999 的整数。'
  }
  if (p.exchangeId && !chosen.value?.price)
    return '请重新选择当前可兑换的物品，或关闭自动兑换。'
  if (p.exchangeId && !reserve(p.reserveDust))
    return '保留星尘须为 0 至 9999999 的整数。'
  return ''
})
const active = computed(() => panel.value?.policy.exchangeId || (main.value && (panel.value?.policy.claim || panel.value?.policy.draw)))

// Activity keys this panel by account and phase. Never reuse a stamp across either boundary.
const controller = new AbortController()
const current = () => !controller.signal.aborted && wishPhase(Date.now()) === props.phase
onBeforeUnmount(() => controller.abort())

async function request(endpoint: '/action' | '/policy' | '/panel', body?: object) {
  if (locked.value || !props.accountId || !current())
    return
  busy.value = true
  error.value = ''
  copyHint.value = ''
  const options = {
    ...panelTransport(props.accountId, current),
    signal: controller.signal,
    timeout: body ? 105000 : 45000,
  }
  try {
    const response = body ? await api.post(base + endpoint, body, options) : await api.get(base + endpoint, options)
    if (!current())
      return
    const data: Panel = response.data?.data
    if (response.data?.ok !== true || !data?.phase || data.phase !== props.phase || !data.policy || !Array.isArray(data.actions))
      throw new Error(response.data?.error || data?.message || '暂未读取到本账号当前阶段的活动，请稍后刷新。')
    panel.value = data
    draft.value = { ...data.policy }
    code.value = ''
  }
  catch (cause: any) {
    if (!current())
      return
    // A timed out write may already have succeeded. Refresh before offering another operation.
    panel.value = undefined
    draft.value = undefined
    code.value = ''
    const fallback = body ? '结果未确认，请刷新核对后再操作。' : '读取失败，请稍后重试。'
    error.value = cause?.response?.data?.error || (cause?.code ? fallback : cause?.message || fallback)
  }
  finally {
    busy.value = false
  }
}

function refresh() {
  if (panel.value)
    return request('/panel')
}
function enter() {
  if (!panel.value)
    return request('/panel')
}
defineExpose({ enter, refresh, busy })

function act(row: Action) {
  const data = panel.value
  if (!data?.stamp || !row.enabled || locked.value || !current() || !data.actions.includes(row))
    return
  if (!main.value && row.action !== 'exchange')
    return
  const body = { stamp: data.stamp, action: row.action }
  const ask = (message: string, extra: object) => {
    confirm.value = { title: row.label, message, endpoint: '/action', body: { ...body, ...extra } }
  }
  switch (row.action) {
    case 'daily':
    case 'milestones':
      return request('/action', body)
    case 'draw':
      if (row.count === 1 || row.count === 10)
        ask(`使用 ${row.count * 10} 张祈愿券，祈愿 ${row.count} 次。`, { count: row.count })
      break
    case 'exchange': {
      const offer = offers.value.find(offer => offer.id === row.id)
      if (offer?.available && offer.price > 0)
        ask(`使用 ${offer.price} 星尘兑换${offer.name} × ${offer.itemCount}。`, { id: offer.id })
      break
    }
    case 'share':
      if (row.ref)
        ask('为本账号生成分享码。生成后请复制并自行发给好友。', { ref: row.ref })
      break
    case 'resolve':
      if (validCode.value)
        ask('使用好友的分享码，为当前账号领取礼包。', { code: code.value.trim() })
      break
  }
}

function submit() {
  const operation = confirm.value
  if (!operation || busy.value)
    return
  confirm.value = undefined
  return request(operation.endpoint, operation.body)
}

function save(stop = false) {
  if (!panel.value || !draft.value || locked.value || (!stop && invalid.value) || !current())
    return
  const policy = { ...(stop ? panel.value.policy : draft.value) }
  if (stop || !main.value)
    Object.assign(policy, { claim: false, draw: 0 })
  if (stop)
    policy.exchangeId = 0
  if (!policy.draw) {
    policy.maxTickets = panel.value.policy.maxTickets
    policy.reserveTickets = panel.value.policy.reserveTickets
  }
  if (!policy.exchangeId)
    policy.reserveDust = panel.value.policy.reserveDust
  const body = { policy, revision: panel.value.revision }
  if (!policy.draw && !policy.exchangeId)
    return request('/policy', body)
  const costs: string[] = []
  if (policy.draw)
    costs.push(`${policy.draw === 10 ? '凑齐十连，每次 100 张' : '单抽，每次 10 张'}祈愿券，每日最多消耗 ${policy.maxTickets} 张，保留 ${policy.reserveTickets} 张。`)
  if (policy.exchangeId) {
    if (!chosen.value?.price)
      return
    costs.push(`花费 ${chosen.value.price} 星尘兑换${chosen.value.name} × ${chosen.value.itemCount}，仅兑换一次，保留 ${policy.reserveDust} 星尘。`)
  }
  confirm.value = { title: '确认自动消耗', message: costs.join(''), endpoint: '/policy', body: { ...body, acceptCost: true } }
}

async function copyCode() {
  const text = panel.value?.shareCode
  if (!text || !current())
    return
  try {
    await navigator.clipboard.writeText(text)
    copyHint.value = '已复制，请自行发送给好友。'
  }
  catch {
    copyHint.value = '请选中上方分享码手动复制。'
  }
}
</script>

<template>
  <section id="snowy-wish" aria-labelledby="snow-title" class="snow rounded-xl bg-white p-4 text-sm shadow dark:bg-gray-800">
    <header class="row">
      <div>
        <h2 id="snow-title" class="flex items-center gap-2 text-base font-semibold">
          <span aria-hidden="true" class="i-fas-snowflake text-sky-600" />
          {{ main ? '雪乡祈愿' : '雪乡兑换' }}
        </h2>
        <p v-if="main" class="hint">
          1 月 11 日 00:00 前可祈愿、分享和领奖，星尘可兑换至 1 月 14 日 00:00（北京时间）。
        </p>
        <p v-else class="hint">
          兑换延长期 · 北京时间 1 月 14 日 00:00 截止。未用的星尘可保留。
        </p>
      </div>
      <BaseButton :loading="busy" :disabled="locked" :variant="panel ? 'secondary' : 'primary'" @click="request('/panel')">
        {{ panel || error ? '刷新雪乡' : '进入雪乡' }}
      </BaseButton>
    </header>
    <p v-if="error" class="mt-2 text-red-600 dark:text-red-300" role="alert">
      {{ error }}
    </p>
    <template v-if="panel && draft">
      <div class="summary" aria-live="polite">
        <div class="flex flex-wrap gap-x-5 gap-y-1">
          <span v-if="main">祈愿券 <b>{{ panel.tickets ?? '未知' }}</b></span>
          <span>星尘 <b>{{ panel.starDust ?? '未知' }}</b></span>
          <span v-if="main">福气值 <b>{{ panel.share?.score ?? '未知' }}</b><span v-if="nextTier">，距 {{ nextTier.threshold }} 档还差 {{ nextTier.remaining }}</span></span>
          <span v-if="main && panel.drop">今日收获掉券 <b>{{ panel.drop.count ?? '未知' }} / {{ panel.drop.limit ?? '未知' }}</b></span>
        </div>
        <p class="hint">
          未用的祈愿券和星尘永久保留。活动结束后，已达标未领的福气奖励由邮件补发。
        </p>
        <p v-if="panel.message" class="font-medium">
          {{ panel.message }}
        </p>
        <p v-if="panel.next && panel.next !== panel.message && !panel.pending?.includes(panel.next)">
          {{ panel.next }}
        </p>
        <p v-if="panel.pending?.length" class="text-amber-700 dark:text-amber-300">
          {{ panel.pending.join('。') }}
        </p>
        <p v-if="panel.recent && panel.recent.message !== panel.message" class="hint">
          {{ formatTime.format(panel.recent.at) }}（北京时间）· {{ panel.recent.message }}
        </p>
      </div>

      <div class="snow-grid">
        <section v-if="main" class="box">
          <h3>围炉祈愿</h3>
          <p class="hint">
            4 品及以上作物有机会变为三种冰雕之一，产量变为 4 倍。每株收获 1 张券，每天最多 10 张。每累计 10 抽额外赠 1 次特殊祈愿。
          </p>
          <p v-if="panel.wish">
            累计 {{ panel.wish.total ?? '未知' }} 抽 · 今日 {{ panel.wish.daily ?? '未知' }}<span v-if="panel.wish.limit != null"> / {{ panel.wish.limit }}</span> 抽 · 特殊祈愿进度 {{ panel.wish.progress ?? '未知' }} / 10
          </p>
          <div v-for="row in draws" :key="row.count" class="row">
            <span>{{ row.count === 10 ? '十连' : '单抽' }}</span>
            <BaseButton :disabled="locked || !row.enabled" @click="act(row)">
              {{ row.label }}
            </BaseButton>
            <small v-if="!row.enabled && row.reason">{{ row.reason }}</small>
          </div>
          <p v-if="!draws.length" class="hint">
            暂无可用的祈愿选项。
          </p>
          <h3>福气奖励</h3>
          <p v-for="tier in panel.share?.tiers" :key="tier.id">
            {{ tier.threshold }} 福气 · {{ tiers[tier.state] || '未知' }}
            <span v-for="reward in tier.rewards" :key="reward.id" class="hint"> {{ reward.name }} × {{ reward.count }}</span>
          </p>
          <div v-for="row in claims" :key="row.action" class="row">
            <BaseButton variant="secondary" :disabled="locked || !row.enabled" @click="act(row)">
              {{ row.label }}
            </BaseButton>
            <span v-if="!row.enabled && row.reason" class="hint">{{ row.reason }}</span>
          </div>
          <p v-if="!panel.share" class="hint">
            暂未读取到福气奖励。
          </p>
        </section>

        <section v-if="main" class="box">
          <h3>有福同享</h3>
          <p class="hint">
            购券可获得礼包，好友领券可积累福气值。分享码仅适用于支持雪乡分享码的面板，请自行选择收件人并发送。
          </p>
          <p v-if="!panel.share">
            分享数据暂缺，请稍后刷新。
          </p>
          <p v-else-if="!links.length">
            当前没有可分享的礼包。
          </p>
          <div v-for="(link, index) in links" :key="link.ref" class="row">
            <span>礼包 {{ index + 1 }} · 已领 {{ link.claimed }}<template v-if="link.limit"> / {{ link.limit }}</template></span>
            <BaseButton v-if="link.button" variant="secondary" :disabled="locked || !link.button.enabled" @click="act(link.button)">
              {{ link.button.label }}
            </BaseButton>
            <small v-if="link.button?.reason && !link.button.enabled">{{ link.button.reason }}</small>
          </div>
          <template v-if="panel.shareCode">
            <div class="row">
              <input readonly aria-label="我的分享码" :value="panel.shareCode">
              <BaseButton variant="secondary" @click="copyCode">
                复制分享码
              </BaseButton>
            </div>
            <p role="status" class="hint">
              {{ copyHint }}
            </p>
          </template>
          <h3>领取好友礼包</h3>
          <p v-if="panel.share" class="hint">
            已领 {{ panel.share.received ?? '未知' }} / {{ panel.share.limit ?? '未知' }}
          </p>
          <div v-if="resolve" class="row">
            <input v-model="code" :disabled="locked || !resolve.enabled" aria-label="好友分享码" autocomplete="off" placeholder="粘贴好友分享码">
            <BaseButton :disabled="locked || !resolve.enabled || !validCode" @click="act(resolve)">
              {{ resolve.label }}
            </BaseButton>
            <small v-if="!resolve.enabled && resolve.reason">{{ resolve.reason }}</small>
            <small v-else-if="code.trim() && !validCode">请粘贴完整的分享码。</small>
          </div>
          <p v-else class="hint">
            暂不可领取好友礼包。
          </p>
        </section>

        <section class="box">
          <h3>星尘兑换</h3>
          <p v-if="!shop.length" class="hint">
            本次未读取到星尘商品。
          </p>
          <div v-for="offer in shop" :key="offer.id" class="row">
            <div>
              {{ offer.name }} × {{ offer.itemCount }}
              <p class="hint">
                {{ offer.price }} 星尘<span v-if="offer.limit != null"> · 已兑 {{ offer.bought ?? '未知' }} / {{ offer.limit }}</span>
              </p>
            </div>
            <BaseButton v-if="offer.button" variant="secondary" :disabled="locked || !offer.available || !offer.button.enabled" @click="act(offer.button)">
              {{ offer.button.label }}
            </BaseButton>
            <small v-if="!offer.available || !offer.button?.enabled">{{ offer.button?.reason || '暂不可兑换' }}</small>
          </div>
        </section>

        <section class="box">
          <div class="row">
            <h3>本账号托管 · {{ active ? '已开启' : '已关闭' }}</h3>
            <BaseButton v-if="active" variant="secondary" :disabled="locked" @click="save(true)">
              停止托管
            </BaseButton>
          </div>
          <p class="hint">
            只用已有库存。自动兑换成功一次后关闭。<span v-if="main">每日用券上限只计托管消耗，待核对的祈愿也占用额度。手动祈愿另行确认。</span>
          </p>
          <template v-if="main">
            <p v-if="panel.usedTickets != null">
              今日托管已用 {{ panel.usedTickets }} 张券<span v-if="panel.policy.draw">，剩余额度 {{ Math.max(0, panel.policy.maxTickets - panel.usedTickets) }} 张</span>
            </p>
            <BaseSwitch v-model="draft.claim" :disabled="locked" label="自动领取每日和福气档位奖励" aria-label="自动领取每日和福气档位奖励" />
            <label>自动祈愿
              <select v-model="draft.draw" aria-label="自动祈愿" :disabled="locked">
                <option :value="0">关闭</option>
                <option :value="1">单抽 · 每次 10 张</option>
                <option :value="10">凑齐十连 · 每次 100 张</option>
              </select>
            </label>
            <template v-if="draft.draw">
              <label>每日用券上限
                <input v-model.number="draft.maxTickets" aria-label="每日用券上限" type="number" :min="draft.draw * 10" max="3000" step="10" :disabled="locked">
              </label>
              <label>保留祈愿券
                <input v-model.number="draft.reserveTickets" aria-label="保留祈愿券" type="number" min="0" max="9999999" :disabled="locked">
              </label>
            </template>
          </template>
          <label>自动兑换一件
            <select v-model="draft.exchangeId" aria-label="自动兑换一件" :disabled="locked">
              <option :value="0">关闭</option>
              <option v-for="target in targets" :key="target.id" :value="target.id">
                {{ target.name }} · {{ target.price }} 星尘
              </option>
            </select>
          </label>
          <label v-if="draft.exchangeId">保留星尘
            <input v-model.number="draft.reserveDust" aria-label="保留星尘" type="number" min="0" max="9999999" :disabled="locked">
          </label>
          <p v-if="invalid" class="text-amber-700 dark:text-amber-300">
            {{ invalid }}
          </p>
          <BaseButton block :disabled="locked || !!invalid" @click="save()">
            保存托管设置
          </BaseButton>
        </section>
      </div>
    </template>
    <ConfirmModal
      :show="!!confirm" :title="confirm?.title" :message="confirm?.message" :loading="busy"
      @close="confirm = undefined" @cancel="confirm = undefined" @confirm="submit"
    />
  </section>
</template>

<style scoped>
.snow {
  --line: var(--surface-border, #dbe3ec);
  min-width: 0;
  scroll-margin-top: 1rem;
  overflow-wrap: anywhere;
}
.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 10px;
}
.hint,
small {
  color: var(--muted-text, #64748b);
  font-size: 0.8125rem;
  line-height: 1.55;
}
small {
  flex-basis: 100%;
}
.summary,
.box {
  padding: 12px;
  border-radius: 12px;
}
.summary {
  margin: 12px 0;
  background: color-mix(in srgb, #38bdf8 10%, transparent);
}
.summary p {
  margin-top: 4px;
}
.snow-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, max(21rem, 50% - 6px)), 1fr));
  gap: 12px;
}
.box {
  display: flex;
  flex-direction: column;
  gap: 10px;
  border: 1px solid var(--line);
  min-width: 0;
}
h3 {
  font-weight: 600;
}
.box > h3:not(:first-child) {
  border-top: 1px solid var(--line);
  padding-top: 12px;
}
input,
select {
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface-1, white);
  color: inherit;
  min-height: 44px;
  width: 100%;
  padding: 6px 10px;
  min-width: 0;
}
.row input {
  flex: 1 1 10rem;
}
</style>
