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
  items: { id: number, name: string, count: number }[]
  spent: number
  pending: boolean
  quiet: boolean
  status: string
}
const props = defineProps<{ accountId: string }>()
const { data, busy, message, error, request } = useGamePanel<Panel>(props.accountId, '/api/friend-items')
const form = ref<Policy>()
const search = ref('')
const expanded = ref(false)
const filtered = computed(() => data.value?.friends.filter(f => f.key === form.value?.peer || f.name.toLowerCase().includes(search.value.trim().toLowerCase())))
const friend = computed(() => data.value?.friends.find(f => f.key === form.value?.peer))
const item = computed(() => data.value?.items.find(i => i.id === form.value?.itemId))
const changed = computed(() => JSON.stringify(form.value) !== JSON.stringify(data.value?.policy))

async function refresh(feedback = '') {
  const result = await request()
  if (result) {
    data.value = result
    form.value = { ...result.policy }
    search.value = ''
  }
  message.value = feedback
}
function toggle() {
  expanded.value = !expanded.value
  if (expanded.value)
    refresh()
}
async function submit(manual: boolean) {
  const p = form.value
  if (!p || !data.value || busy.value)
    return
  const target = friend.value?.name
  if ((manual || p.enabled) && (!target || !window.confirm(manual
    ? `在「${target}」的农场使用 1 个${item.value?.name}？`
    : `允许自动在「${target}」的农场使用${item.value?.name}，每日最多 ${p.limit} 个，保留 ${p.reserve} 个？`))) {
    return
  }
  const args = manual ? { itemId: p.itemId, peer: p.peer } : { policy: { ...p } }
  const result = await request<{ message: string }>(manual ? '/use' : '/policy', {
    revision: data.value.revision,
    confirm: true,
    ...args,
  })
  if (result)
    await refresh(result.message)
}
</script>

<template>
  <section class="rounded-lg bg-white p-4 text-sm shadow dark:bg-gray-800">
    <button type="button" class="w-full flex items-center justify-between gap-2 text-left font-medium" :aria-expanded="expanded" @click="toggle">
      <span>好友农场互动道具 <span class="text-xs text-gray-500 dark:text-gray-400">小兔子 · 发疯大葱</span></span>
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
      <p v-if="message" role="status" class="text-emerald-600 dark:text-emerald-400">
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
              <option v-for="i in data.items" :key="i.id" :value="i.id">{{ i.name }} · 库存 {{ i.count }}</option>
            </select>
          </label>
        </div>
        <div class="grid items-end gap-3 sm:grid-cols-3">
          <label>保留数量<input v-model.number="form.reserve" type="number" min="0" max="999999"></label>
          <label>每日自动上限（1–20）<input v-model.number="form.limit" type="number" min="1" max="20"></label>
          <label class="flex items-center gap-2 py-2"><input v-model="form.enabled" type="checkbox">自动对指定好友使用</label>
        </div>
        <p class="text-xs text-gray-500 dark:text-gray-400">
          自动互动跟随好友总开关，每次 1 个。小兔子间隔至少 1 小时，发疯大葱至少 4 小时。每日按北京时间重置。手动使用也会保留库存。
        </p>
        <div class="flex flex-wrap items-center gap-3">
          <button class="rounded-md bg-emerald-600 px-4 py-2 text-white disabled:opacity-50" :disabled="!friend || data.quiet || data.pending || !item || item.count <= data.policy.reserve || form.reserve !== data.policy.reserve" @click="submit(true)">
            手动使用 1 个
          </button>
          <button class="border border-gray-300 rounded-md px-4 py-2 disabled:opacity-50" :disabled="!changed || (form.enabled && !friend)" @click="submit(false)">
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
