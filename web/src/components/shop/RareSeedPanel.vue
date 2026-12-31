<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ConfirmModal from '@/components/ConfirmModal.vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseSwitch from '@/components/ui/BaseSwitch.vue'
import { useGamePanel } from '@/composables/useGamePanel'
import { useShopStore } from '@/stores/shop'
import { formatDuration } from '@/utils/duration'

type Currency = 1001 | 1014 | 1004
interface Policy {
  smart: boolean
  enabled: boolean
  perSlot: number
  seedIds: number[]
  budget: Record<Currency, number>
}
interface Slot {
  slot: number
  seed: number
  name: string
  image: string
  valid: boolean
  remaining: number
  limit: number
  discount: number
  owned?: number
  wanted?: number
  unit: number
  currencyName: string
  outcome: string
}
interface Panel {
  policy: Policy
  revision: string
  day: string
  spent: Record<Currency, number>
  selected: { id: number, name: string }[]
  shop?: { slots: Slot[], ends: number, recommendation?: string }
  now: number
  notice?: string
}
const props = defineProps<{ accountId: string }>()
const shop = useShopStore()
const ready = computed(() => !!props.accountId && props.accountId === shop.readyAccountId)
const { data, busy, error, message, request } = useGamePanel<Panel>(props.accountId, '/api/shop/rare')
const currencies = [{ id: 1001, name: '金币' }, { id: 1014, name: '穗华' }, { id: 1004, name: '钻石' }] as const
const outcomes: Record<string, string> = { confirmed: '本轮已购', observed: '库存已减少', reserved: '正在核对', retired: '已停止重复购买', rejected: '本轮已跳过' }
const draft = ref<Policy>({ enabled: false, smart: false, perSlot: 1, seedIds: [], budget: { 1001: 0, 1014: 0, 1004: 0 } })
const advanced = ref(false)
const limited = ref(false)
const diamonds = ref(false)
const confirming = ref(false)
const savedDraft = ref('')
const editingRevision = ref('')
const purchasing = computed(() => !!data.value?.policy.enabled && !!data.value.policy.smart)
const savedSelection = computed(() => limited.value ? draft.value.seedIds : [])
const edited = computed(() => JSON.stringify([draft.value, limited.value]))
const dirty = computed(() => !!savedDraft.value && (savedDraft.value !== edited.value || diamonds.value))
const conflict = computed(() => dirty.value && editingRevision.value !== data.value?.revision)
const changedLimits = computed(() => data.value && !sameLimits(draft.value, data.value.policy))
const stopping = computed(() => !draft.value.enabled && !!data.value?.policy.enabled)
const clock = ref(0)
const syncAt = ref(0)
const lastRead = ref(0)
let timer: ReturnType<typeof setInterval> | undefined
const remaining = computed(() => {
  if (!data.value?.shop)
    return null
  return Math.max(0, Math.ceil((data.value.shop.ends * 1000 - data.value.now - (clock.value - syncAt.value)) / 1000))
})
const choiceNames = computed(() => draft.value.seedIds.map(id => ({
  id,
  name: data.value?.shop?.slots.find(row => row.seed === id)?.name || data.value?.selected?.find(row => row.id === id)?.name || `种子 ${id}`,
})))
const total = computed(() => currencies.filter(c => draft.value.budget[c.id] > 0).map(c => `${draft.value.budget[c.id].toLocaleString()} ${c.name}`).join('、'))
const problem = computed(() => {
  const policy = draft.value
  if (stopping.value)
    return ''
  if (limited.value && !policy.seedIds.length)
    return '请在货架上选择品种，或关闭「仅购买选中品种」'
  if (!Number.isInteger(policy.perSlot) || policy.perSlot < 1 || policy.perSlot > 99)
    return '每格数量应为 1 至 99 的整数'
  if (currencies.some(({ id }) => !Number.isInteger(policy.budget[id]) || policy.budget[id] < 0 || policy.budget[id] > 1000000000) || (policy.enabled && !total.value))
    return '至少设置一项每日预算，金额为 0 至 10 亿的整数'
  if (policy.smart && (policy.budget[1004] || policy.budget[1014]))
    return '智能补货仅使用金币'
  if (policy.enabled && dirty.value && policy.budget[1004] && !diamonds.value)
    return '请确认允许使用钻石，或将钻石预算设为 0'
  return ''
})
const selection = computed(() => limited.value ? `仅购买${choiceNames.value.map(s => s.name).join('、')}。` : '适用于所有已识别的稀有种子。')
const review = computed(() => draft.value.smart
  ? `每个品种最多补到 ${draft.value.perSlot} 颗，优先缺货和折扣。每日最多使用 ${draft.value.budget[1001].toLocaleString()} 金币，同时保留至少九成金币。不花钻石或穗华。${selection.value}`
  : `每天最多使用 ${total.value}，每轮每格最多 ${draft.value.perSlot} 颗。${selection.value}保存后将自动执行。`)
function sameLimits(a: Policy, b: Policy) {
  return a.enabled === b.enabled && !!a.smart === !!b.smart && a.perSlot === b.perSlot
    && currencies.every(c => a.budget[c.id] === b.budget[c.id])
}
function validPanel(value: Panel) {
  const policy = value.policy
  return typeof value.revision === 'string' && !!value.revision && typeof policy?.enabled === 'boolean'
    && (policy.smart == null || typeof policy.smart === 'boolean')
    && Number.isInteger(policy.perSlot) && policy.perSlot >= 1 && policy.perSlot <= 99
    && Array.isArray(policy.seedIds) && policy.seedIds.every(id => Number.isSafeInteger(id) && id > 0)
    && currencies.every(({ id }) => Number.isSafeInteger(policy.budget?.[id]) && policy.budget[id] >= 0
      && Number.isSafeInteger(value.spent?.[id]) && value.spent[id] >= 0)
}
function setMode(smart = false) {
  draft.value.smart = smart
  diamonds.value = false
  if (smart) {
    draft.value.budget[1004] = 0
    draft.value.budget[1014] = 0
  }
}
function apply(value: Panel) {
  draft.value = { ...value.policy, smart: !!value.policy.smart, seedIds: [...value.policy.seedIds], budget: { ...value.policy.budget } }
  limited.value = !!draft.value.seedIds.length
  if (!data.value && draft.value.enabled && !draft.value.smart)
    advanced.value = true
  diamonds.value = false
  editingRevision.value = value.revision
  savedDraft.value = edited.value
}
let generation = 0
function isCurrent(started: number) {
  if (started === generation)
    return true
  // 旧请求结束前已重连时补读一次，只重读商品，不重放写操作。
  if (ready.value)
    void refresh()
  return false
}
async function refresh() {
  if (!ready.value || busy.value || confirming.value)
    return
  const started = generation
  const value = await request()
  if (!isCurrent(started) || !value)
    return
  if (!validPanel(value) || (value.shop && (!Array.isArray(value.shop.slots) || !Number.isFinite(value.now)))) {
    error.value = '未读取到完整的稀有种子设置，请重新刷新'
    return
  }
  syncAt.value = Date.now()
  clock.value = syncAt.value
  if (!dirty.value && data.value?.revision !== value.revision)
    apply(value)
  data.value = value
}
const smartSettings = computed<Policy>(() => {
  const saved = data.value?.policy
  const cap = saved?.budget[1001] || 300000
  return {
    enabled: true,
    smart: true,
    perSlot: saved?.smart ? saved.perSlot : 3,
    seedIds: [...savedSelection.value],
    budget: { 1001: saved?.smart ? cap : Math.min(300000, cap), 1004: 0, 1014: 0 },
  }
})
const smartSummary = computed(() => {
  const { perSlot, budget, seedIds } = smartSettings.value
  if (limited.value && !seedIds.length)
    return '请在货架上选取品种，或在购买设置中取消仅购买选中品种。'
  const scope = seedIds.length ? `仅补充选定的 ${seedIds.length} 种，` : ''
  return `${scope}每种补到 ${perSlot} 颗，每日最多使用 ${budget[1001].toLocaleString()} 金币，保留至少九成余额。`
})
const allowShortcut = computed(() => !!data.value && !busy.value && !confirming.value && !conflict.value
  && (purchasing.value ? !dirty.value : !changedLimits.value && !!remaining.value && (!limited.value || !!draft.value.seedIds.length)))
async function toggleSmart() {
  if (!data.value || !allowShortcut.value)
    return
  const policy = purchasing.value ? { ...data.value.policy, enabled: false } : smartSettings.value
  await persist(policy, false)
}
function toggleSeed(id: number) {
  if (busy.value || confirming.value)
    return
  advanced.value = true
  limited.value = true
  const list = draft.value.seedIds
  draft.value.seedIds = list.includes(id) ? list.filter(key => key !== id) : [...list, id]
}
async function save() {
  if (busy.value || !data.value || !dirty.value || conflict.value || problem.value)
    return
  if (draft.value.enabled && !confirming.value) {
    confirming.value = true
    return
  }
  confirming.value = false
  const policy = stopping.value
    ? { ...data.value.policy, enabled: false }
    : { ...draft.value, seedIds: [...savedSelection.value], budget: { ...draft.value.budget } }
  await persist(policy, policy.enabled && diamonds.value)
}
async function persist(policy: Policy, allowDiamonds: boolean) {
  if (!ready.value || busy.value || !data.value)
    return
  const started = generation
  const revision = data.value.revision
  const result = await request('/policy', { revision, policy, allowDiamonds })
  if (!isCurrent(started) || !result)
    return
  if (!validPanel(result) || result.revision === revision || !sameLimits(result.policy, policy)
    || result.policy.seedIds.join(',') !== policy.seedIds.join(',')) {
    error.value = '回执与购买设置不一致，请刷新核对'
    return
  }
  data.value = { ...data.value, ...result }
  apply(data.value)
  if (policy.enabled)
    await refresh()
  if (!error.value && data.value?.revision === result.revision)
    message.value = policy.enabled ? '已保存，下一轮检查时按预算购买' : '设置已保存，自动购买已关闭'
}
watch(ready, (online) => {
  generation++
  if (online) {
    void refresh()
  }
  else {
    confirming.value = false
    data.value = null
  }
}, { immediate: true, flush: 'sync' })
onMounted(() => {
  timer = setInterval(() => {
    clock.value = Date.now()
    const due = remaining.value === 0 || data.value?.policy.enabled
    if (ready.value && !busy.value && !confirming.value && due && document.visibilityState === 'visible'
      && clock.value - Math.max(lastRead.value, syncAt.value) >= (remaining.value === 0 ? 30000 : 60000)) {
      lastRead.value = clock.value
      void refresh()
    }
  }, 1000)
})
onBeforeUnmount(() => clearInterval(timer))
defineExpose({ refresh, busy })
</script>

<template>
  <section v-if="ready" aria-label="稀有种子" class="auto-surface auto-stack">
    <div class="rare-banner flex flex-wrap items-center justify-between gap-4 rounded-2xl p-5 text-white">
      <div>
        <div class="flex flex-wrap items-center gap-2">
          <span class="i-fas-seedling text-lg text-amber-200" />
          <h2 class="text-lg font-bold">
            稀有种子
          </h2>
          <span v-if="data" class="rounded-full bg-white/15 px-2 py-1 text-xs">{{ data.policy.enabled ? data.policy.smart ? '智能补货中' : '自动购买中' : '自动购买关闭' }}</span>
        </div>
        <p class="mt-1 text-sm text-white/85">
          自动购买仅限本轮普通货架，不花钻石刷新。若游戏提供看广告后再买一次的机会，请在游戏内自行完成。
        </p>
      </div>
      <div v-if="remaining != null" class="rounded-xl bg-black/15 px-4 py-2">
        <div class="text-xs text-white/80">
          距离换货
        </div>
        <strong class="text-xl tabular-nums">{{ remaining ? formatDuration(remaining) : '请刷新货架' }}</strong>
      </div>
    </div>
    <p v-if="error || data?.notice" role="alert" class="rounded-xl bg-amber-50 p-3 text-sm text-amber-800 dark:bg-amber-900/25 dark:text-amber-200">
      {{ error || data?.notice }}
    </p>
    <p v-if="!data && busy" role="status" class="p-5 text-center text-sm text-gray-500">
      正在读取本轮货架…
    </p>
    <template v-if="data">
      <div class="auto-block auto-row">
        <div class="min-w-0 flex-1" style="flex-basis: 18rem">
          <h3 class="auto-title">
            <span class="auto-icon"><span class="i-carbon-sprout" aria-hidden="true" /></span>
            {{ purchasing ? '智能补货中' : '智能补货' }}
            <span class="auto-caption">仅用金币</span>
          </h3>
          <p class="auto-muted mt-2">
            {{ data.policy.smart && data.policy.enabled ? data.shop?.recommendation || '优先缺货品种和折扣，库存充足时跳过' : smartSummary }}
          </p>
          <p v-if="purchasing ? dirty : changedLimits" class="auto-caption">
            购买设置有修改，先保存或还原后再切换智能补货。
          </p>
          <p v-if="purchasing" class="auto-caption tabular-nums">
            今日已用及预留 {{ data.spent[1001].toLocaleString() }} / {{ data.policy.budget[1001].toLocaleString() }} 金币
          </p>
        </div>
        <BaseButton :loading="busy" :disabled="!allowShortcut" @click="toggleSmart">
          {{ purchasing ? '暂停智能补货' : '开启智能补货' }}
        </BaseButton>
      </div>
      <div v-if="data.shop?.slots.length" class="rare-stock grid grid-cols-2 gap-2 sm:grid-cols-4 sm:gap-3">
        <button
          v-for="slot in data.shop.slots" :key="slot.slot"
          type="button" class="rare-item relative min-w-0 flex flex-col items-center gap-1.5 rounded-2xl p-3 disabled:opacity-60"
          :aria-pressed="limited && draft.seedIds.includes(slot.seed)" :disabled="!slot.valid || busy || confirming || !remaining" @click="toggleSeed(slot.seed)"
        >
          <span v-if="limited && draft.seedIds.includes(slot.seed)" class="i-carbon-checkmark-filled absolute right-2 top-2 text-lg text-emerald-600 dark:text-emerald-400" />
          <span class="grid h-16 w-16 place-items-center rounded-full bg-emerald-100/60 dark:bg-emerald-800/30">
            <img v-if="slot.image" :src="slot.image" alt="" class="h-14 w-14 object-contain">
            <span v-else class="i-carbon-sprout text-3xl text-emerald-600" />
          </span>
          <strong class="text-sm">{{ slot.name }}</strong>
          <span v-if="slot.discount < 10" class="absolute left-2 top-2 rounded-lg bg-amber-100 px-1.5 py-0.5 text-xs text-amber-900">{{ slot.discount }} 折</span>
          <span v-if="slot.owned != null" class="text-xs text-emerald-800 dark:text-emerald-300">背包 {{ slot.owned }} 颗</span>
          <span v-if="slot.valid" class="text-xs text-amber-700 font-semibold tabular-nums dark:text-amber-300">{{ slot.unit.toLocaleString() }} {{ slot.currencyName }} / 颗</span>
          <span class="text-xs text-gray-600 dark:text-gray-400">{{ outcomes[slot.outcome] || (!slot.valid ? '条件不全，跳过' : slot.remaining ? `剩余 ${slot.remaining} / ${slot.limit}` : '已售罄') }}</span>
        </button>
      </div>
      <p v-else-if="!data.notice" class="py-3 text-center text-sm text-gray-500">
        本轮暂无稀有种子
      </p>
      <p v-if="!advanced && message" role="status" class="text-sm text-emerald-700 dark:text-emerald-300">
        {{ message }}
      </p>
      <button
        type="button" class="auto-row auto-block w-full font-semibold"
        :aria-expanded="advanced" aria-controls="rare-settings" @click="advanced = !advanced"
      >
        <span class="auto-title"><span class="auto-icon"><span class="i-carbon-settings" aria-hidden="true" /></span>购买设置</span>
        <span v-if="dirty" class="auto-pending">未保存</span>
        <span class="inline-flex items-center gap-1 text-xs text-gray-600 font-normal dark:text-gray-300">
          {{ advanced ? '收起' : '品种、库存与预算' }}
          <span :class="advanced ? 'i-carbon-chevron-up' : 'i-carbon-chevron-down'" />
        </span>
      </button>
      <form id="rare-settings" :hidden="!advanced" class="auto-stack" @submit.prevent="save">
        <fieldset :disabled="busy || confirming" class="auto-block auto-stack">
          <div class="auto-columns">
            <div>
              <BaseSwitch v-model="draft.enabled" label="自动购买稀有种子" />
              <p class="auto-caption">
                {{ draft.enabled ? '根据货架余量和今日剩余预算购买。' : '停用后保留已保存的品种和预算。' }}
              </p>
            </div>
            <div>
              <BaseSwitch :model-value="draft.smart" label="按库存智能补货" :disabled="!draft.enabled" @update:model-value="setMode" />
              <p class="auto-caption">
                {{ draft.smart ? '优先补缺货和折扣品种，至少保留九成金币。' : '开启后仅用金币，穗华和钻石预算将清零。' }}
              </p>
            </div>
          </div>
          <div class="rare-budgets auto-fields">
            <label>
              {{ draft.smart ? '每个品种补到' : '每格最多购买' }}
              <input v-model.number="draft.perSlot" type="number" min="1" max="99" step="1" inputmode="numeric" :disabled="!draft.enabled">
              <span class="auto-muted">1 至 99 颗</span>
            </label>
            <label v-for="currency in currencies" :key="currency.id">
              {{ currency.name }}每日预算
              <input
                v-model.number="draft.budget[currency.id]" type="number" min="0" max="1000000000" step="1"
                :aria-label="`${currency.name}每日预算`" inputmode="numeric" :disabled="!draft.enabled || (draft.smart && currency.id !== 1001)"
                @input="currency.id === 1004 && (diamonds = false)"
              >
              <span class="auto-muted tabular-nums">已用及预留 {{ data.spent[currency.id].toLocaleString() }}</span>
            </label>
          </div>
          <p class="auto-muted">
            预算为 0 的币种不会使用。每天北京时间零点重置，回执不完整的订单保留预算。
          </p>
          <div v-if="draft.enabled && draft.budget[1004] > 0" class="auto-note is-cost">
            <BaseSwitch v-model="diamonds" label="允许使用钻石购种" />
            <p>每日最多 {{ draft.budget[1004].toLocaleString() }} 钻石。修改金额后需重新确认。</p>
          </div>
        </fieldset>
        <fieldset :disabled="busy || confirming || stopping" class="auto-block">
          <BaseSwitch v-model="limited" label="仅购买选中品种" />
          <p class="auto-caption">
            {{ limited ? '点击上方货架添加，换货后仍保留选择。' : '允许购买所有已识别且预算足够的稀有种子。' }}
          </p>
          <div v-if="limited && choiceNames.length" class="mt-3 flex flex-wrap gap-2">
            <button
              v-for="seed in choiceNames" :key="seed.id" type="button" class="auto-button"
              :aria-label="`移除${seed.name}`" @click="toggleSeed(seed.id)"
            >
              {{ seed.name }} <span class="i-carbon-close" aria-hidden="true" />
            </button>
          </div>
        </fieldset>
        <div class="auto-savebar">
          <p role="status" class="auto-muted" :class="{ 'auto-note is-cost': conflict || !!problem || !!error }">
            {{ conflict ? '其他页面已更新购买设置，请载入新设置。' : problem || error || (dirty ? stopping ? '仅停用，保留已保存的设置。' : '购买设置尚未保存' : message || '购买设置已同步') }}
          </p>
          <button v-if="dirty" type="button" class="auto-button" :disabled="busy || confirming" @click="apply(data)">
            {{ conflict ? '载入新设置' : '还原' }}
          </button>
          <BaseButton type="submit" :loading="busy" :disabled="!dirty || !!problem || conflict || confirming">
            {{ stopping ? '停用自动购买' : '保存购买设置' }}
          </BaseButton>
        </div>
      </form>
    </template>
    <ConfirmModal :show="confirming" title="开启稀有种子自动购买" :message="review" confirm-text="确认预算并开启" :loading="busy" @confirm="save" @cancel="confirming = false" @close="confirming = false" />
  </section>
</template>

<style scoped>
.rare-banner {
  background:
    radial-gradient(ellipse at 85% 180%, #8bba73 0%, transparent 58%), linear-gradient(105deg, #12463d, #247960);
}
.rare-item {
  border: 1px solid var(--surface-border, #d9e2e1);
  background: linear-gradient(145deg, color-mix(in srgb, #4fb58e 5%, transparent), transparent);
  transition:
    background-color 0.18s,
    border-color 0.18s;
}
.rare-item[aria-pressed='true'],
.rare-item:enabled:hover {
  border-color: #269976;
  background-color: #20b48612;
}
.rare-budgets {
  align-items: start;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  container-type: inline-size;
}
.rare-budgets label {
  min-width: 0;
}
.rare-budgets input:disabled {
  opacity: 1;
}
@media (min-width: 65rem) {
  .rare-budgets {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
}
@container (max-width: 21rem) {
  .rare-budgets label {
    grid-column: 1 / -1;
  }
}
</style>
