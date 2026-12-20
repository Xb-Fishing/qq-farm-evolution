<script setup lang="ts">
import { computed, ref } from 'vue'
import { useGamePanel } from '@/composables/useGamePanel'

interface Policy {
  enabled: boolean
  itemId: number
  peer: string
  reserve: number
  limit: number
}
interface Panel {
  policy: Policy
  revision: string
  friends: { key: string, name: string }[]
  items: { id: number, name: string, count: number | string, intervalHours: number, placement: boolean }[]
  spent: number
  pending: boolean
  quiet: boolean
  status: string
  weekly?: { state: 'available' | 'reached' | 'unavailable', remaining?: number, resetsAt?: number } | null
}
const props = defineProps<{ accountId: string }>()
const { data, busy, message, error, request } = useGamePanel<Panel>(props.accountId, '/api/friend-items')
const form = ref<Policy>()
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
const changed = computed(() => JSON.stringify(form.value) !== JSON.stringify(data.value?.policy))
const validPolicy = computed(() => {
  const p = form.value
  return Boolean(p && item.value && Number.isInteger(p.limit) && p.limit >= 1 && p.limit <= 20
    && Number.isInteger(p.reserve) && p.reserve >= 0 && p.reserve <= 999999)
})
const canUse = computed(() => {
  const panel = data.value
  const selected = item.value
  if (!panel || !selected || !friend.value || panel.quiet || panel.pending || !Number.isSafeInteger(panel.policy.reserve)
    || panel.policy.reserve < 0 || form.value?.reserve !== panel.policy.reserve) {
    return false
  }
  const count = selected.count
  return (typeof count === 'string' ? /^[1-9]\d*$/.test(count) : Number.isSafeInteger(count))
    && BigInt(count) > BigInt(panel.policy.reserve)
})

async function refresh(feedback = '') {
  const result = await request()
  data.value = result
  form.value = result ? { ...result.policy } : undefined
  search.value = ''
  message.value = feedback
}
function toggle() {
  expanded.value = !expanded.value
  if (expanded.value && !busy.value)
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
    await refresh(result.message)
  }
  else {
    data.value = null
    form.value = undefined
    message.value = '请刷新库存与好友，核对上次提交的结果。'
  }
}
</script>

<template>
  <section class="rounded-lg bg-white p-4 text-sm shadow dark:bg-gray-800">
    <button type="button" class="w-full flex items-center justify-between gap-2 text-left font-medium" :aria-expanded="expanded" @click="toggle">
      <span>好友农场互动道具</span>
      <span class="text-emerald-600 dark:text-emerald-400">{{ expanded ? '收起' : '展开' }}</span>
    </button>
    <div v-if="expanded" class="mt-3 space-y-3">
      <div class="flex flex-wrap items-center gap-3">
        <button type="button" class="text-blue-500" :disabled="busy" @click="refresh()">
          {{ busy ? '读取或提交中…' : '刷新库存与好友' }}
        </button>
        <span v-if="data">{{ data.policy.enabled ? '自动互动已开启' : '自动互动关闭' }} · 今日自动额度已用 {{ data.spent }}/{{ data.policy.limit }}</span>
      </div>
      <p v-if="error" role="alert" class="text-red-500">
        {{ error }}
      </p>
      <p v-if="message" role="status" class="text-gray-700 dark:text-gray-300">
        {{ message }}
      </p>
      <fieldset v-if="data && form" :disabled="busy" class="min-w-0 space-y-3">
        <p v-if="data.status && data.status !== message" class="text-amber-600 dark:text-amber-400">
          {{ data.status }}
        </p>
        <p v-if="data.quiet">
          好友静默时段内暂停互动
        </p>
        <div class="grid gap-3 sm:grid-cols-3">
          <label>搜索好友<input v-model="search" type="search" placeholder="昵称或备注"></label>
          <label>目标好友
            <select v-model="form.peer">
              <option value="">请选择好友</option>
              <option v-if="form.peer && !friend" :value="form.peer" disabled>原好友暂不可用</option>
              <option v-for="f in filtered" :key="f.key" :value="f.key">{{ f.name }}</option>
            </select>
          </label>
          <label>互动道具
            <select v-model="form.itemId">
              <option v-for="i in data.items" :key="i.id" :value="i.id">{{ i.name }} · 可用 {{ i.count }}</option>
            </select>
          </label>
        </div>
        <div v-if="friend" role="status" class="rounded-lg bg-slate-50 px-3 py-2 text-sm leading-5 dark:bg-slate-900/50">
          <strong v-if="weekly?.state === 'reached'" class="text-amber-700 dark:text-amber-300">
            本周亲密度已达上限{{ data.policy.enabled ? '，自动互动暂停' : '' }}
          </strong>
          <strong v-else-if="weekly?.state === 'available'" class="text-emerald-700 dark:text-emerald-300">
            本周还能增加 {{ weekly.remaining }} 点亲密度
          </strong>
          <strong v-else-if="weekly?.state === 'unavailable'">未读到本周额度，本次不自动消耗道具</strong>
          <strong v-else>按目标好友的本周亲密度额度自动互动</strong>
          <div v-if="weekly?.state === 'reached'" class="mt-1 text-xs text-slate-600 leading-5 dark:text-slate-300">
            {{ resetLabel }}重新核对额度。手动使用仍会消耗道具。
          </div>
          <div v-else class="mt-1 text-xs text-slate-600 leading-5 dark:text-slate-300">
            自动使用前会核对周额度，达到上限后停用至下周。手动使用由你确认。
          </div>
        </div>
        <div class="grid items-end gap-3 sm:grid-cols-3">
          <label>保留数量<input v-model.number="form.reserve" type="number" min="0" max="999999"></label>
          <label>每日自动上限（1–20）<input v-model.number="form.limit" type="number" min="1" max="20"></label>
          <label class="flex items-center gap-2 py-2"><input v-model="form.enabled" type="checkbox">自动对指定好友{{ item?.placement ? '放置' : '使用' }}</label>
        </div>
        <p class="text-xs text-gray-500 dark:text-gray-400">
          自动互动跟随好友总开关，每次 1 个。<span v-if="item">所选道具的自动间隔至少 {{ item.intervalHours }} 小时。</span>
          每日额度按北京时间重置。手动互动也会保留库存。
        </p>
        <p v-if="item?.placement" class="text-xs text-gray-500 dark:text-gray-400">
          仅在目标好友的农场放置烟花，优先使用最早到期的可用批次。点燃由玩家自行操作，亲密度以游戏结算为准。
        </p>
        <div class="flex flex-wrap items-center gap-3">
          <button type="button" class="rounded-md bg-emerald-600 px-4 py-2 text-white disabled:opacity-50" :disabled="!canUse" @click="submit(true)">
            手动{{ item?.placement ? '放置' : '使用' }} 1 个
          </button>
          <button type="button" class="border border-gray-300 rounded-md px-4 py-2 disabled:opacity-50" :disabled="!validPolicy || !changed || (form.enabled && !friend)" @click="submit(false)">
            保存设置
          </button>
          <span v-if="form.reserve !== data.policy.reserve">请先保存保留数量</span>
        </div>
      </fieldset>
    </div>
  </section>
</template>

<style scoped>
select,
input:not([type='checkbox']) {
  display: block;
  width: 100%;
  margin-top: 0.25rem;
  padding: 0.45rem;
  border: 1px solid #94a3b880;
  border-radius: 0.4rem;
  background-color: transparent;
}
option {
  color: #111827;
  background-color: #fff;
}
</style>
