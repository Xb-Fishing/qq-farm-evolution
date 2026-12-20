<script setup lang="ts">
import { computed, ref, useId } from 'vue'
import BaseSwitch from '@/components/ui/BaseSwitch.vue'
import { useGamePanel } from '@/composables/useGamePanel'

interface Policy {
  enabled: boolean
  itemId: number
  peer: string
  reserve: number
  limit: number
}
type Amount = number | string
interface FriendItem {
  id: number
  name: string
  count: Amount
  stock?: Amount | null
  locked?: Amount
  expired?: Amount
  incomplete?: boolean
  intervalHours: number
  placement: boolean
}
interface Panel {
  policy: Policy
  revision: string
  friends: { key: string, name: string }[]
  items: FriendItem[]
  spent: number
  pending: boolean
  quiet: boolean
  status: string
  weekly?: { state: 'available' | 'reached' | 'unavailable', remaining?: number, resetsAt?: number } | null
}
const props = defineProps<{ accountId: string }>()
const { data, busy, message, error, request } = useGamePanel<Panel>(props.accountId, '/api/friend-items')
const form = ref<Policy>()
const choiceName = useId()
const search = ref('')
const expanded = ref(false)
const filtered = computed(() => data.value?.friends.filter(f => f.key === form.value?.peer || f.name.toLowerCase().includes(search.value.trim().toLowerCase())))
const friend = computed(() => data.value?.friends.find(f => f.key === form.value?.peer))
const item = computed(() => data.value?.items.find(i => i.id === form.value?.itemId))
const weekly = computed(() => {
  const saved = data.value?.policy
  return saved && saved.peer === friend.value?.key && saved.itemId === item.value?.id ? data.value?.weekly : null
})
const resetLabel = computed(() => {
  const time = weekly.value?.resetsAt
  if (!time)
    return '新一周'
  const stamp = new Date(time + 8 * 3600000)
  const clock = [stamp.getUTCHours(), stamp.getUTCMinutes()].map(v => String(v).padStart(2, '0')).join(':')
  return `北京时间 ${stamp.getUTCMonth() + 1} 月 ${stamp.getUTCDate()} 日 ${clock} 后`
})
const changed = computed(() => !!form.value && JSON.stringify(form.value) !== JSON.stringify(data.value?.policy))
const validPolicy = computed(() => {
  const p = form.value
  return Boolean(p && item.value && Number.isInteger(p.limit) && p.limit >= 1 && p.limit <= 20
    && Number.isInteger(p.reserve) && p.reserve >= 0 && p.reserve <= 999999)
})
function quantity(value?: Amount) {
  if (typeof value === 'number')
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null
  return typeof value === 'string' && /^(?:0|[1-9]\d*)$/.test(value) ? BigInt(value) : null
}

const available = computed(() => quantity(item.value?.count))
const reserved = computed(() => {
  const saved = data.value?.policy.reserve
  if (available.value === null || !saved || !Number.isSafeInteger(saved) || saved < 0 || saved !== form.value?.reserve)
    return ''
  const left = available.value - BigInt(saved)
  return left > 0n ? `保留 ${saved} 个后还可用 ${left} 个` : '已达保留数量，暂停使用'
})
const excluded = computed(() => {
  const row = item.value
  if (!row)
    return ''
  const notes: string[] = []
  if (quantity(row.locked))
    notes.push(`锁定 ${row.locked} 个`)
  if (quantity(row.expired))
    notes.push(`已过期 ${row.expired} 个`)
  if (row.incomplete)
    notes.push('部分批次信息不完整')
  return notes.length ? `${notes.join('，')}。这些道具不计入可用量。` : ''
})
const canUse = computed(() => {
  const panel = data.value
  const selected = item.value
  if (!panel || !selected || !friend.value || panel.quiet || panel.pending || !Number.isSafeInteger(panel.policy.reserve)
    || panel.policy.reserve < 0 || form.value?.reserve !== panel.policy.reserve) {
    return false
  }
  return available.value !== null && available.value > BigInt(panel.policy.reserve)
})

async function refresh(feedback = '', keepDraft = false) {
  const draft = keepDraft && changed.value ? form.value : undefined
  const result = await request()
  data.value = result
  form.value = result ? draft ?? { ...result.policy } : undefined
  search.value = ''
  message.value = feedback
}
function toggle() {
  expanded.value = !expanded.value
  if (expanded.value && !busy.value && !changed.value)
    refresh()
}
async function submit(manual: boolean) {
  const p = form.value
  const panel = data.value
  const selected = item.value
  if (!p || !panel || !selected || busy.value || (manual ? !canUse.value : !validPolicy.value || !changed.value))
    return
  const target = friend.value?.name
  if (manual || p.enabled) {
    if (!target)
      return
    const action = selected.placement ? '放置' : '使用'
    const note = selected.placement ? '\n仅放置烟花，点燃由玩家自行操作。实际结算以游戏为准。' : ''
    const confirmation = manual
      ? `在「${target}」的农场${action} 1 个「${selected.name}」，保留 ${panel.policy.reserve} 个？`
      : `允许自动在「${target}」的农场${action}「${selected.name}」？\n每次 1 个，间隔至少 ${selected.intervalHours} 小时，每日最多 ${p.limit} 个，保留 ${p.reserve} 个。`
    const warning = manual && weekly.value?.state === 'reached' ? '\n本周亲密度已达上限，仍会消耗道具。' : ''
    if (!window.confirm(confirmation + note + warning))
      return
  }
  const args = manual ? { itemId: p.itemId, peer: p.peer } : { policy: { ...p } }
  const result = await request<{ message: string }>(manual ? '/use' : '/policy', {
    revision: panel.revision,
    confirm: true,
    ...args,
  })
  if (result) {
    await refresh(result.message, manual)
  }
  else {
    data.value = null
    form.value = undefined
    message.value = '请刷新库存与好友，核对上次提交的结果。'
  }
}
</script>

<template>
  <section class="auto-surface auto-block mb-3">
    <button type="button" class="auto-row min-h-11 w-full text-left" :aria-expanded="expanded" @click="toggle">
      <span class="auto-title"><span class="auto-icon"><span class="i-carbon-gift" aria-hidden="true" /></span>好友农场互动道具</span>
      <span v-if="!expanded && changed" class="auto-pending">未保存</span>
      <span class="auto-muted flex items-center gap-1">
        {{ expanded ? '收起' : '展开' }}
        <span class="i-carbon-chevron-down" :class="{ 'rotate-180': expanded }" aria-hidden="true" />
      </span>
    </button>
    <div v-if="expanded" class="auto-stack mt-2" :aria-busy="busy">
      <div class="auto-row">
        <div v-if="data" class="auto-muted tabular-nums">
          <strong>{{ data.policy.enabled ? '自动互动已开启' : '自动互动关闭' }}</strong> · 今日自动额度已用 {{ data.spent }}/{{ data.policy.limit }}
        </div>
        <button type="button" class="auto-button" :disabled="busy" @click="refresh()">
          <span class="i-carbon-renew" aria-hidden="true" />
          {{ busy ? '读取或提交中…' : changed ? '刷新库存与好友并还原' : '刷新库存与好友' }}
        </button>
      </div>
      <p v-if="error" role="alert" class="text-red-700 dark:text-red-300">
        {{ error }}
      </p>
      <p v-if="message" role="status" class="auto-note">
        {{ message }}
      </p>
      <fieldset v-if="data && form" :disabled="busy" class="auto-stack">
        <legend class="sr-only">
          互动对象与用量
        </legend>
        <div v-if="data.quiet || data.pending || (data.status && data.status !== message)" class="auto-note is-cost" role="status">
          <p v-if="data.quiet">
            好友静默时段内暂停互动
          </p>
          <p v-if="data.status && data.status !== message">
            {{ data.status }}
          </p>
          <p v-else-if="data.pending">
            上次互动的库存变动尚未确认，已暂停使用。
          </p>
        </div>
        <fieldset class="friend-inventory">
          <legend class="mb-2 font-semibold">
            互动道具
          </legend>
          <div class="item-options">
            <label v-for="choice in data.items" :key="choice.id" class="item-choice" :class="{ selected: form.itemId === choice.id }">
              <span class="item-name">
                <strong>{{ choice.name }}</strong>
                <input v-model="form.itemId" type="radio" :name="choiceName" :value="choice.id">
              </span>
              <span class="item-totals">
                <span>可用 <b>{{ choice.count }}</b></span>
                <span class="auto-muted">背包 {{ choice.stock ?? '—' }}</span>
              </span>
            </label>
          </div>
          <div v-if="item && (item.id === 6001 || excluded || reserved)" class="auto-caption" role="status">
            <span v-if="item.id === 6001">玉兔望月在背包中也叫“烟花桶”。</span>
            <span v-if="excluded">{{ excluded }}</span>
            <span v-if="reserved">{{ reserved }}</span>
          </div>
        </fieldset>
        <div class="auto-fields">
          <label>搜索好友
            <input v-model="search" type="search" placeholder="昵称或备注">
          </label>
          <label>目标好友
            <select v-model="form.peer">
              <option value="">请选择好友</option>
              <option v-if="form.peer && !friend" :value="form.peer" disabled>原好友暂不可用</option>
              <option v-for="f in filtered" :key="f.key" :value="f.key">{{ f.name }}</option>
            </select>
          </label>
        </div>
        <div v-if="friend" role="status" class="auto-note" :class="{ 'is-cost': weekly?.state === 'reached' || weekly?.state === 'unavailable' }">
          <strong v-if="weekly?.state === 'reached'">
            本周亲密度已达上限{{ data.policy.enabled ? '，自动互动暂停' : '' }}
          </strong>
          <strong v-else-if="weekly?.state === 'available'" class="text-emerald-700 dark:text-emerald-300">
            本周还能增加 {{ weekly.remaining }} 点亲密度
          </strong>
          <strong v-else-if="weekly?.state === 'unavailable'">未读到本周额度，本次不自动消耗道具</strong>
          <strong v-else>按目标好友的本周亲密度额度自动互动</strong>
          <div v-if="weekly?.state === 'reached'" class="mt-1">
            {{ resetLabel }}重新核对额度。手动使用仍会消耗道具。
          </div>
          <div v-else class="mt-1">
            自动使用前会核对周额度，达到上限后停用至下周。手动使用由你确认。
          </div>
        </div>
        <div class="auto-columns interact-options">
          <div>
            <BaseSwitch v-model="form.enabled" :label="item?.placement ? '自动对指定好友放置' : '自动对指定好友使用'" />
            <p class="auto-caption">
              跟随好友总开关，每次 1 个<span v-if="item">，间隔至少 {{ item.intervalHours }} 小时</span>，每日额度按北京时间重置。手动互动也会保留库存。
            </p>
          </div>
          <div class="auto-fields">
            <label>保留数量
              <input v-model.number="form.reserve" type="number" min="0" max="999999" inputmode="numeric">
            </label>
            <label>每日自动上限（1–20）
              <input v-model.number="form.limit" type="number" min="1" max="20" inputmode="numeric">
            </label>
          </div>
        </div>
        <p v-if="item?.placement" class="auto-note">
          仅在目标好友的农场放置烟花，优先使用最早到期的可用批次。点燃由玩家自行操作，亲密度以游戏结算为准。
        </p>
        <p v-if="!validPolicy" class="auto-pending" role="alert">
          保留数量需为 0 至 999999 的整数，每日自动上限需为 1 至 20 的整数。
        </p>
        <p v-else-if="form.enabled && !friend" class="auto-muted" role="status">
          请先选择一位可用的目标好友。
        </p>
        <p v-else-if="form.reserve !== data.policy.reserve" class="auto-muted" role="status">
          请先保存保留数量
        </p>
        <div class="auto-savebar">
          <button type="button" class="auto-button" :disabled="!canUse || busy" @click="submit(true)">
            <span class="i-carbon-send" aria-hidden="true" />
            手动{{ item?.placement ? '放置' : '使用' }} 1 个
          </button>
          <span v-if="changed" class="auto-pending">未保存</span>
          <button type="button" class="auto-button is-primary" :disabled="busy || !validPolicy || !changed || (form.enabled && !friend)" @click="submit(false)">
            保存设置
          </button>
        </div>
      </fieldset>
    </div>
  </section>
</template>

<style scoped>
.friend-inventory {
  min-width: 0;
  container-type: inline-size;
}

.item-options {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.5rem;
}

.item-choice {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 0.25rem;
  padding: 0.625rem;
  border: 1px solid var(--surface-border-strong);
  border-radius: 0.75rem;
  font-size: 0.8125rem;
  cursor: pointer;
  touch-action: manipulation;
}

.item-choice.selected {
  background: var(--auto-tint);
  border-color: var(--auto-accent);
  box-shadow: inset 0 0 0 1px var(--auto-accent);
}

.item-choice:has(input:focus-visible) {
  outline: 2px solid var(--auto-accent);
  outline-offset: 2px;
}

.item-name,
.item-totals {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.25rem;
}

.item-name input {
  flex: none;
  width: 1rem;
  height: 1rem;
}

.item-totals {
  flex-wrap: wrap;
  font-variant-numeric: tabular-nums;
}

.item-totals b {
  font-size: 1rem;
}

@container (min-width: 40rem) {
  .item-options {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
  .item-choice {
    padding: 0.75rem;
  }
}

@container (max-width: 18rem) {
  .item-choice {
    padding-inline: 0.4375rem;
  }
  .item-name input {
    width: 0.875rem;
    height: 0.875rem;
  }
}

.interact-options .auto-fields {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
</style>
