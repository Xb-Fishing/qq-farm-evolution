<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import ConfirmModal from '@/components/ConfirmModal.vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseSwitch from '@/components/ui/BaseSwitch.vue'
import { useGamePanel } from '@/composables/useGamePanel'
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
const { data, busy, error, message, request } = useGamePanel<Panel>(props.accountId, '/api/shop/rare')
const currencies = [{ id: 1001, name: '金币' }, { id: 1014, name: '穗华' }, { id: 1004, name: '钻石' }] as const
const outcomes: Record<string, string> = { confirmed: '本轮已购', observed: '库存已减少', reserved: '正在核对', retired: '已停止重复购买', rejected: '本轮已跳过' }
const draft = ref<Policy>({ enabled: false, smart: false, perSlot: 1, seedIds: [], budget: { 1001: 0, 1014: 0, 1004: 0 } })
const advanced = ref(false)
const limited = ref(false)
const diamonds = ref(false)
const confirming = ref(false)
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
  if (!policy.enabled)
    return ''
  if (!Number.isInteger(policy.perSlot) || policy.perSlot < 1 || policy.perSlot > 99)
    return '每格数量应为 1 至 99 的整数'
  if (currencies.some(({ id }) => !Number.isInteger(policy.budget[id]) || policy.budget[id] < 0 || policy.budget[id] > 1000000000) || !total.value)
    return '至少设置一项每日预算，金额为 0 至 10 亿的整数'
  if (limited.value && !policy.seedIds.length)
    return '请在货架上选择允许自动购买的种子'
  if (policy.smart && (policy.budget[1004] || policy.budget[1014]))
    return '智能补货仅使用金币'
  if (policy.budget[1004] && !diamonds.value)
    return '请确认允许使用钻石，或将钻石预算设为 0'
  return ''
})
const review = computed(() => draft.value.smart
  ? `每个品种最多补到 ${draft.value.perSlot} 颗，优先缺货和折扣。每日最多使用 ${draft.value.budget[1001].toLocaleString()} 金币，同时保留至少九成金币。不花钻石或穗华。`
  : `每天最多使用 ${total.value}，每轮每格最多 ${draft.value.perSlot} 颗。${limited.value ? `仅购买 ${choiceNames.value.map(s => s.name).join('、')}。` : '适用于所有已识别的稀有种子。'}保存后将自动执行。`)
function apply(value: Panel) {
  draft.value = { ...value.policy, seedIds: [...value.policy.seedIds], budget: { ...value.policy.budget } }
  limited.value = !!draft.value.seedIds.length
  if (draft.value.enabled && !draft.value.smart)
    advanced.value = true
  diamonds.value = false
}
async function refresh(keepDraft = false) {
  if (busy.value)
    return
  confirming.value = false
  const value = await request()
  if (value) {
    syncAt.value = Date.now()
    clock.value = syncAt.value
    if (!keepDraft || data.value?.revision !== value.revision)
      apply(value)
    data.value = value
  }
}
const smartSettings = computed<Policy>(() => {
  const saved = data.value?.policy
  const cap = saved?.budget[1001] || 300000
  return {
    enabled: true,
    smart: true,
    perSlot: saved?.smart ? saved.perSlot : 3,
    seedIds: limited.value ? [...draft.value.seedIds] : [],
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
async function toggleSmart() {
  if (!data.value || busy.value)
    return
  const enable = !data.value.policy.smart || !data.value.policy.enabled
  if (enable) {
    draft.value = { ...smartSettings.value, seedIds: [...smartSettings.value.seedIds], budget: { ...smartSettings.value.budget } }
    limited.value = draft.value.seedIds.length > 0
    diamonds.value = false
  }
  else {
    draft.value = { ...draft.value, enabled: false }
  }
  confirming.value = true
  await save()
}
function toggleSeed(id: number) {
  advanced.value = true
  limited.value = true
  const list = draft.value.seedIds
  draft.value.seedIds = list.includes(id) ? list.filter(key => key !== id) : [...list, id]
}
async function save() {
  if (busy.value || !data.value || problem.value)
    return
  if (draft.value.enabled && !confirming.value) {
    confirming.value = true
    return
  }
  confirming.value = false
  const policy = draft.value.enabled ? { ...draft.value, seedIds: limited.value ? draft.value.seedIds : [] } : { ...data.value.policy, enabled: false }
  const result = await request('/policy', { revision: data.value.revision, policy, allowDiamonds: diamonds.value })
  if (result) {
    data.value = { ...data.value, ...result }
    apply(data.value)
    if (policy.enabled)
      await refresh()
    message.value = policy.enabled ? '已保存，下一轮检查时按预算购买' : '已停用自动购买'
  }
}
onMounted(() => {
  void refresh()
  timer = setInterval(() => {
    clock.value = Date.now()
    const due = remaining.value === 0 || data.value?.policy.enabled
    if (!busy.value && !confirming.value && due && document.visibilityState === 'visible'
      && clock.value - Math.max(lastRead.value, syncAt.value) >= (remaining.value === 0 ? 30000 : 60000)) {
      lastRead.value = clock.value
      void refresh(true)
    }
  }, 1000)
})
onBeforeUnmount(() => clearInterval(timer))
defineExpose({ refresh, busy })
</script>

<template>
  <section aria-label="稀有种子" class="space-y-4">
    <div class="rare-banner flex flex-wrap items-center justify-between gap-4 rounded-2xl p-5 text-white">
      <div>
        <div class="flex items-center gap-2">
          <span class="i-fas-seedling text-lg text-amber-200" />
          <h2 class="text-lg font-bold">
            稀有种子
          </h2>
          <span class="rounded-full bg-white/15 px-2 py-1 text-xs">{{ data?.policy.enabled ? data.policy.smart ? '智能补货中' : '自动购买中' : '自动购买关闭' }}</span>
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
      <div class="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-emerald-50/80 p-4 text-sm dark:bg-emerald-900/20">
        <div class="min-w-0 flex-1" style="flex-basis: 18rem">
          <h3 class="font-semibold">
            {{ data.policy.enabled && data.policy.smart ? '智能补货中' : '智能补货' }}
          </h3>
          <p class="mt-1 leading-relaxed">
            {{ data.policy.smart && data.policy.enabled ? data.shop?.recommendation || '优先缺货品种和折扣，库存充足时跳过' : smartSummary }}
          </p>
          <p v-if="data.policy.smart && data.policy.enabled" class="mt-1 text-xs text-gray-600 tabular-nums dark:text-gray-300">
            今日已用及预留 {{ data.spent[1001].toLocaleString() }} / {{ data.policy.budget[1001].toLocaleString() }} 金币
          </p>
        </div>
        <BaseButton :loading="busy" :disabled="(!data.shop || (limited && !draft.seedIds.length)) && !(data.policy.smart && data.policy.enabled)" @click="toggleSmart">
          {{ data.policy.smart && data.policy.enabled ? '暂停智能补货' : '开启智能补货' }}
        </BaseButton>
      </div>
      <div v-if="data.shop?.slots.length" class="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <button
          v-for="slot in data.shop.slots" :key="slot.slot"
          type="button" class="rare-item relative min-w-0 flex flex-col items-center gap-1.5 rounded-2xl p-3 disabled:opacity-60"
          :aria-pressed="limited && draft.seedIds.includes(slot.seed)" :disabled="!slot.valid || busy || !remaining" @click="toggleSeed(slot.seed)"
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
          <span class="text-xs text-gray-500 dark:text-gray-400">{{ outcomes[slot.outcome] || (!slot.valid ? '条件不全，跳过' : slot.remaining ? `剩余 ${slot.remaining} / ${slot.limit}` : '已售罄') }}</span>
        </button>
      </div>
      <p v-else-if="!data.notice" class="py-3 text-center text-sm text-gray-500">
        本轮暂无稀有种子
      </p>
      <p v-if="!advanced && message" role="status" class="text-sm text-emerald-700 dark:text-emerald-300">
        {{ message }}
      </p>
      <button
        type="button" class="min-h-12 w-full flex items-center justify-between gap-3 rounded-xl bg-slate-50 px-4 text-sm font-semibold dark:bg-slate-700/40"
        :aria-expanded="advanced" aria-controls="rare-settings" @click="advanced = !advanced"
      >
        <span class="inline-flex items-center gap-2"><span class="i-carbon-settings" />购买设置</span>
        <span class="inline-flex items-center gap-1 text-xs text-gray-600 font-normal dark:text-gray-300">
          {{ advanced ? '收起' : '品种、库存与预算' }}
          <span :class="advanced ? 'i-carbon-chevron-up' : 'i-carbon-chevron-down'" />
        </span>
      </button>
      <form v-show="advanced" id="rare-settings" class="space-y-4" @submit.prevent="save">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <label class="flex items-center gap-2 text-sm"><input v-model="draft.smart" type="checkbox" class="h-4 w-4 accent-emerald-600" @change="draft.budget[1004] = draft.budget[1014] = 0">按库存智能补货</label>
          <BaseSwitch v-model="draft.enabled" label="自动购买稀有种子" />
        </div>
        <fieldset :disabled="busy" class="grid min-w-0 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <label class="text-sm">{{ draft.smart ? '每个品种补到' : '每格最多购买' }}
            <input v-model.number="draft.perSlot" type="number" min="1" max="99" step="1" class="rare-input" :disabled="!draft.enabled">
          </label>
          <label v-for="currency in currencies" :key="currency.id" class="min-w-0 text-sm">{{ currency.name }}每日预算
            <input v-model.number="draft.budget[currency.id]" type="number" min="0" max="1000000000" step="1" class="rare-input" :disabled="!draft.enabled || (draft.smart && currency.id !== 1001)">
            <span class="mt-1 block text-xs text-gray-500 dark:text-gray-400">今日已用及预留 {{ data.spent[currency.id]?.toLocaleString() || 0 }}</span>
          </label>
        </fieldset>
        <div class="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
          <label class="flex items-center gap-2"><input v-model="limited" type="checkbox" class="h-4 w-4 accent-emerald-600">仅购买选中品种</label>
          <span class="text-xs text-gray-500 dark:text-gray-400">点击上方种子选取品种，跨轮换保留</span>
          <label v-if="draft.enabled && draft.budget[1004] > 0" class="flex items-center gap-2 text-amber-700 dark:text-amber-300">
            <input v-model="diamonds" type="checkbox" class="h-4 w-4 accent-amber-600">允许使用钻石购种
          </label>
        </div>
        <div v-if="limited" class="flex flex-wrap gap-2">
          <button v-for="seed in choiceNames" :key="seed.id" type="button" class="rounded-lg bg-emerald-50 px-2 py-1 text-sm text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200" :aria-label="`移除${seed.name}`" @click="toggleSeed(seed.id)">
            {{ seed.name }} ×
          </button>
        </div>
        <div class="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-4 dark:border-slate-700">
          <p role="status" class="text-xs leading-relaxed" :class="problem ? 'text-amber-700 dark:text-amber-300' : 'text-gray-500 dark:text-gray-400'">
            {{ problem || message || '预算为 0 的币种不会使用。北京时间零点重置，回执不完整的订单保留预算。' }}
          </p>
          <BaseButton type="submit" :loading="busy" :disabled="!!problem">
            {{ draft.enabled || !data.policy.enabled ? '保存购买设置' : '停用自动购买' }}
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
.rare-input {
  display: block;
  width: 100%;
  margin-top: 0.4rem;
  padding: 0.65rem 0.75rem;
  border: 1px solid var(--surface-border, #cbd5e1);
  border-radius: 0.7rem;
  background: transparent;
  font-variant-numeric: tabular-nums;
}
.rare-input:focus {
  outline: 2px solid #249773;
}
</style>
