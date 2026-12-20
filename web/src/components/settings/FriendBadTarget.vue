<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import api from '@/api'

interface Friend {
  gid: number
  name: string
  level: number
}

const props = defineProps<{ accountId: string, disabled: boolean }>()
const target = defineModel<string>({ required: true })
const query = ref('')
const friends = ref<Friend[]>([])
const loading = ref(false)
const failed = ref(false)
const retry = ref(0)
const selecting = computed(() => Boolean(target.value))
const selected = computed(() => friends.value.find(row => String(row.gid) === target.value))
const matches = computed(() => {
  const term = query.value.trim().toLowerCase()
  return friends.value.filter(row => !term || row.name.toLowerCase().includes(term) || String(row.gid).includes(term))
})

watch([() => props.accountId, selecting, retry], async ([accountId, active], _, onCleanup) => {
  friends.value = []
  query.value = ''
  loading.value = false
  failed.value = false
  if (!active || !accountId)
    return

  const controller = new AbortController()
  onCleanup(() => controller.abort())
  loading.value = true
  try {
    const { data } = await api.get('/api/friends', {
      params: { scope: 'bad' },
      headers: { 'x-account-id': accountId },
      signal: controller.signal,
      errorFeedback: 'consumer',
    })
    if (controller.signal.aborted || props.accountId !== accountId)
      return
    if (!data?.ok || !Array.isArray(data.data))
      throw new Error('好友列表不可用')
    const rows = new Map<number, Friend>()
    for (const row of data.data) {
      const gid = Number(row?.gid)
      if (Number.isSafeInteger(gid) && gid > 0 && String(gid) === String(row.gid)) {
        rows.set(gid, { gid, name: String(row.name || '未命名好友'), level: Number(row.level) || 0 })
      }
    }
    friends.value = [...rows.values()]
  }
  catch {
    if (!controller.signal.aborted)
      failed.value = true
  }
  finally {
    if (!controller.signal.aborted)
      loading.value = false
  }
}, { immediate: true })
</script>

<template>
  <section aria-label="放虫放草范围" class="auto-block auto-stack text-sm target-filter">
    <div class="auto-row">
      <div class="auto-title">
        <span class="auto-icon"><span class="i-carbon-user-follow" aria-hidden="true" /></span>
        放虫放草范围
      </div>
      <div class="target-options" role="group" aria-label="好友选择方式">
        <button
          v-for="option in [{ value: false, name: '自动选择' }, { value: true, name: '只对指定好友' }]"
          :key="option.name"
          type="button"
          :disabled="disabled"
          :aria-pressed="selecting === option.value"
          class="rounded-lg px-2 text-sm font-medium"
          @click="target = option.value ? target || 'choose' : ''"
        >
          {{ option.name }}
        </button>
      </div>
    </div>
    <template v-if="selecting">
      <div class="flex items-center justify-between gap-2" aria-live="polite">
        <div v-if="loading" class="text-gray-500">
          正在读取好友…
        </div>
        <div v-else-if="failed" class="text-amber-700 dark:text-amber-300">
          好友列表读取失败，原选择已保留
        </div>
        <div v-else-if="selected" class="min-w-0 truncate text-blue-700 font-medium dark:text-blue-300">
          已选 {{ selected.name }} · {{ selected.gid }}
        </div>
        <div v-else-if="target !== 'choose'" class="text-amber-700 dark:text-amber-300">
          原好友不在可选列表中，系统不会改选其他人
        </div>
        <div v-else>
          请选择一位好友
        </div>
        <button type="button" :disabled="disabled || loading" class="shrink-0 py-1 text-xs text-blue-700 dark:text-blue-300" @click="retry++">
          {{ failed ? '重试' : '刷新列表' }}
        </button>
      </div>
      <div v-if="!failed && !loading" class="min-w-0 overflow-hidden border border-gray-200 rounded-lg bg-white dark:border-gray-700 dark:bg-gray-900">
        <input
          v-model="query"
          type="search"
          aria-label="搜索好友"
          placeholder="搜索昵称、备注或编号"
          class="w-full bg-transparent px-3 py-2.5 focus:ring-2 focus:ring-blue-500 focus:ring-inset"
        >
        <div class="grid grid-cols-1 max-h-48 overflow-y-auto overscroll-contain border-t border-gray-100 md:grid-cols-2 dark:border-gray-700">
          <button
            v-for="row in matches"
            :key="row.gid"
            type="button"
            :disabled="disabled"
            :aria-pressed="String(row.gid) === target"
            class="min-w-0 w-full flex items-center gap-2 px-3 py-2.5 text-left hover:bg-blue-50 dark:hover:bg-blue-950"
            :class="String(row.gid) === target ? 'bg-blue-50 text-blue-700 dark:bg-blue-950 dark:text-blue-300' : ''"
            @click="target = String(row.gid)"
          >
            <span :class="String(row.gid) === target ? 'i-carbon-checkmark-filled text-blue-600 dark:text-blue-300' : 'i-carbon-radio-button text-gray-400'" class="shrink-0 text-base" aria-hidden="true" />
            <span class="min-w-0 flex-1 truncate">{{ row.name }}</span>
            <span v-if="row.level > 0" class="shrink-0 text-xs">Lv.{{ row.level }}</span>
            <span class="shrink-0 text-xs text-gray-500 tabular-nums dark:text-gray-400">{{ row.gid }}</span>
          </button>
          <p v-if="!matches.length" class="col-span-full p-3 text-center text-gray-500 dark:text-gray-400">
            {{ friends.length ? '没有匹配的好友' : '暂无可选好友，已排除黑名单' }}
          </p>
        </div>
      </div>
    </template>
    <p class="text-xs text-gray-600 leading-relaxed dark:text-gray-300">
      {{ selecting ? '仅对所选好友放虫、放草。好友不在列表、被拉黑或次数用完时跳过。好友页的在线捣乱也受此范围限制。' : '优先选择符合条件的高等级好友。在线捣乱名单可在好友页单独设置。' }}
    </p>
  </section>
</template>

<style scoped>
.target-options {
  display: flex;
  gap: 0.25rem;
  padding: 0.25rem;
  background: var(--surface-1);
  border: 1px solid var(--surface-border);
  border-radius: 0.8rem;
}
.target-options button {
  color: var(--auto-muted);
}
.target-options button[aria-pressed='true'] {
  background: var(--auto-tint);
  color: var(--auto-accent);
}
.target-filter button {
  min-height: 2.75rem;
}
.target-filter button:disabled {
  opacity: 0.65;
}
@media (max-width: 32rem) {
  .target-options {
    width: 100%;
  }
  .target-options button {
    flex: 1 1 auto;
    font-size: 0.82rem;
  }
}
</style>
