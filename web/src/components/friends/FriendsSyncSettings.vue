<script setup lang="ts">
import { storeToRefs } from 'pinia'
import { computed, nextTick, onBeforeUnmount, ref } from 'vue'
import { useFriendStore } from '@/stores/friend'
import { useToastStore } from '@/stores/toast'

const props = defineProps<{ accountId: string, online: boolean }>()
const store = useFriendStore()
const toast = useToastStore()
const {
  friends,
  friendListReady,
  knownFriendGids,
  knownFriendError,
  knownFriendListReady,
  knownFriendSettingsLoading,
  knownFriendSettingsSaving,
} = storeToRefs(store)
const busy = computed(() => knownFriendSettingsLoading.value || knownFriendSettingsSaving.value)
const canCompare = computed(() => props.online && friendListReady.value && knownFriendListReady.value && friends.value.length > 0)
const roster = computed(() => new Map(friends.value.map(row => [Number(row.gid), row.name] as const)))
const dialog = ref<HTMLDialogElement | null>(null)
const mode = ref<'list' | 'add' | 'remove'>('list')
const query = ref('')
const input = ref('')
const removeIds = ref<number[]>([])
const removingUnmatched = ref(false)
const error = ref('')
let disposed = false
onBeforeUnmount(() => {
  disposed = true
  dialog.value?.close?.()
})

const entries = computed(() => knownFriendGids.value.map(Number).map(gid => ({
  gid,
  name: roster.value.get(gid),
  matched: roster.value.has(gid),
})))
const matched = computed(() => entries.value.filter(row => row.matched).length)
const filtered = computed(() => entries.value.filter(row => String(row.gid).includes(query.value.trim())))
const missing = computed(() => canCompare.value ? filtered.value.filter(row => !row.matched).map(row => row.gid) : [])
const caption = computed(() => {
  if (knownFriendError.value)
    return knownFriendError.value
  if (busy.value)
    return knownFriendSettingsSaving.value ? '正在更新名单…' : '正在读取名单…'
  if (!knownFriendListReady.value)
    return '刷新后查看已保存的好友编号'
  if (!entries.value.length)
    return '点击刷新同步名单，从游戏中补充好友编号。'
  if (!canCompare.value)
    return `已保存 ${entries.value.length} 个编号 · 暂无可比对的好友列表`
  const difference = entries.value.length - matched.value
  return difference ? `已匹配 ${matched.value} 位 · ${difference} 个编号不在当前列表` : `${matched.value} 个已保存编号均已匹配`
})
const title = computed(() => ({ add: '批量新增 GID', list: '好友同步名单', remove: '确认移出名单' })[mode.value])
const parsed = computed(() => {
  const tokens = input.value.trim().split(/[,，\s]+/).filter(Boolean)
  const ids = tokens.map(Number)
  if (tokens.some((token, i) => !/^\d+$/.test(token) || !Number.isSafeInteger(ids[i]) || Number(ids[i]) <= 0))
    return null
  return [...new Set(ids)]
})

function present(view: typeof mode.value) {
  error.value = ''
  mode.value = view
  if (!dialog.value?.open)
    dialog.value?.showModal()
  void nextTick(() => dialog.value?.querySelector<HTMLElement>('[data-initial-focus]')?.focus())
}
async function refresh(syncQQ = true) {
  if (busy.value)
    return
  const owner = props.accountId
  error.value = ''
  if (props.online) {
    try {
      await store.fetchFriends(owner, true, syncQQ)
    }
    catch {
      // A saved list is still available when the game cannot supply the roster.
    }
  }
  if (!disposed)
    await store.fetchKnownFriendSettings(owner)
}
function reviewRemoval(ids: number[], unmatched = false) {
  removingUnmatched.value = unmatched
  removeIds.value = [...ids]
  present('remove')
}
async function applyRemoval() {
  if (busy.value || !knownFriendListReady.value || !removeIds.value.length)
    return
  const ids = removeIds.value
  const allPresent = ids.every(id => entries.value.some(row => row.gid === id))
  if (!allPresent || (removingUnmatched.value && !ids.every(id => missing.value.includes(id)))) {
    present('list')
    error.value = '好友列表已变化，请重新选择。'
    return
  }
  const result = removingUnmatched.value
    ? await store.removeUnsyncedKnownFriendGids(props.accountId, ids)
    : { ok: await store.removeKnownFriendGid(props.accountId, Number(ids[0])), removedCount: 1 }
  if (disposed || !result.ok)
    return
  present('list')
  toast.success(`已移出 ${result.removedCount} 个编号`)
}
async function add() {
  if (busy.value || !parsed.value?.length)
    return
  const result = await store.batchAddKnownFriendGids(props.accountId, parsed.value)
  if (disposed || !result.ok)
    return
  input.value = ''
  dialog.value?.close()
  if (result.addedCount)
    toast.success(`已添加 ${result.addedCount} 个编号`)
  else
    toast.info('名单中没有新增编号')
  if (props.online)
    await refresh(false)
}
</script>

<template>
  <section class="auto-surface auto-block" aria-label="QQ 好友同步">
    <div class="auto-row">
      <div class="min-w-0 flex-1 basis-56">
        <h3 class="auto-title">
          <span class="auto-icon"><span class="i-carbon-user-multiple" aria-hidden="true" /></span>
          好友同步
          <span v-if="knownFriendListReady" class="auto-caption">{{ entries.length }} 个编号</span>
        </h3>
        <p class="auto-muted mt-2" role="status">
          {{ caption }}
        </p>
        <p v-if="store.qqSyncError" role="alert" class="mt-2 text-sm text-red-700 dark:text-red-300">
          {{ store.qqSyncError }}
        </p>
      </div>
      <div class="sync-actions flex flex-wrap items-center gap-2">
        <button type="button" class="auto-button" aria-label="刷新同步名单" title="刷新同步名单" :disabled="busy || store.loading" @click="refresh()">
          <span class="i-carbon-renew text-base" :class="{ 'animate-spin': knownFriendSettingsLoading }" aria-hidden="true" />
        </button>
        <button type="button" class="auto-button" :disabled="busy || !knownFriendListReady" @click="query = ''; present('list')">
          查看名单
        </button>
        <button type="button" class="auto-button is-primary" :disabled="busy" @click="present('add')">
          <span class="i-carbon-add" aria-hidden="true" />添加 GID
        </button>
      </div>
    </div>
    <dialog ref="dialog" class="sync-dialog auto-block" aria-labelledby="sync-title" @cancel="knownFriendSettingsSaving && $event.preventDefault()">
      <div class="auto-stack">
        <header class="auto-row">
          <h3 id="sync-title" class="auto-title">
            {{ title }}
          </h3>
          <button type="button" class="auto-button" aria-label="关闭名单" :disabled="knownFriendSettingsSaving" @click="dialog?.close()">
            <span class="i-carbon-close text-lg" aria-hidden="true" />
          </button>
        </header>
        <div v-if="knownFriendError || error" class="auto-note is-cost" role="alert">
          {{ knownFriendError || error }}
          <button v-if="knownFriendError" type="button" class="auto-button" :disabled="busy" @click="refresh()">
            刷新名单
          </button>
        </div>
        <form v-if="mode === 'add'" class="auto-stack" @submit.prevent="add">
          <label class="auto-stack">
            <span>好友编号，用换行、逗号或空格分隔</span>
            <textarea v-model="input" data-initial-focus inputmode="numeric" rows="5" placeholder="输入一个或多个 GID" :disabled="busy" :aria-invalid="!parsed" />
          </label>
          <div class="auto-row">
            <span class="auto-muted" role="status">{{ parsed ? `去重后 ${parsed.length} 个编号` : '请输入有效的正整数编号' }}</span>
            <button type="submit" class="auto-button is-primary" :disabled="busy || !parsed?.length || !!knownFriendError">
              确认添加
            </button>
          </div>
        </form>
        <template v-else-if="mode === 'remove'">
          <p>从同步名单移出 {{ removeIds.length }} 个编号。游戏好友关系将保留。</p>
          <p class="auto-muted break-all">
            {{ removeIds.join('、') }}
          </p>
          <div class="flex flex-wrap justify-end gap-2">
            <button type="button" class="auto-button" data-initial-focus :disabled="busy" @click="present('list')">
              返回
            </button>
            <button type="button" class="auto-button text-red-600" :disabled="busy || !knownFriendListReady" @click="applyRemoval">
              确认移出
            </button>
          </div>
        </template>
        <template v-else>
          <label class="auto-stack">
            <span class="auto-muted">{{ caption }}</span>
            <input v-model="query" type="search" class="w-full" inputmode="numeric" aria-label="搜索 GID" placeholder="搜索 GID" data-initial-focus>
          </label>
          <p v-if="!filtered.length" class="auto-muted">
            {{ query ? '没有匹配的编号' : '还没有保存好友编号' }}
          </p>
          <ul v-else class="divide-y divide-slate-200 dark:divide-slate-700">
            <li v-for="row in filtered" :key="row.gid" class="auto-row py-2">
              <span class="min-w-0 flex-1 break-all tabular-nums">{{ row.gid }}</span>
              <span class="auto-muted min-w-0 flex-1 break-all">{{ canCompare ? (row.matched ? row.name || '已匹配' : '未匹配') : '已保存' }}</span>
              <button type="button" class="auto-button" :aria-label="`移出编号 ${row.gid}`" :disabled="busy || !knownFriendListReady" @click="reviewRemoval([row.gid])">
                移出
              </button>
            </li>
          </ul>
          <button v-if="missing.length" type="button" class="auto-button" :disabled="busy" @click="reviewRemoval(missing, true)">
            移出当前结果中未匹配的 {{ missing.length }} 个编号
          </button>
        </template>
      </div>
    </dialog>
  </section>
</template>

<style scoped>
@media (max-width: 32rem) {
  .sync-actions {
    display: grid;
    width: 100%;
    grid-template-columns: 2.75rem 1fr 1fr;
  }
  .sync-actions .auto-button {
    padding-inline: 0.25rem;
    min-width: 0;
  }
}
.sync-dialog {
  width: min(32rem, 94vw);
  max-height: 85dvh;
  margin: auto;
  color: var(--theme-text);
  box-shadow: 0 18px 70px #05102636;
  overscroll-behavior: contain;
}
.sync-dialog::backdrop {
  background: #0b183466;
}
.sync-dialog textarea {
  color: inherit;
  background: var(--surface-1);
  border: 1px solid var(--surface-border-strong);
  border-radius: 0.75rem;
  width: 100%;
  padding: 0.75rem;
}
</style>
