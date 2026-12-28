<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import api from '@/api'
import UpdateLogModal from '@/components/login/UpdateLogModal.vue'
import BaseButton from '@/components/ui/BaseButton.vue'

interface UpdateState {
  releasePage?: string
  phase: string
  updatedAt?: number
  currentVersion: string | null
  latestVersion: string | null
  updateAvailable: boolean
  message: string
  installAllowed?: boolean
  installBlockedMessage?: string
  releaseNotes?: { markdown: string, expiresAt: number }
}
const props = withDefaults(defineProps<{ canUpdate?: boolean }>(), { canUpdate: false })
const allowed = ref(false)
const canUpdate = computed(() => props.canUpdate && allowed.value)
const refreshing = ref(false)
const update = ref<UpdateState | null>(null)
const pending = ref(false)
const error = ref('')
const paneRejection = ref(false)
const logMode = ref<'history' | 'upgrade' | null>(null)
let logTrigger: HTMLElement | null = null
const canInstall = computed(() => canUpdate.value && update.value?.updateAvailable
  && update.value.installAllowed !== false && !paneRejection.value)
let timer: ReturnType<typeof setTimeout> | undefined
let notesTimer: ReturnType<typeof setTimeout> | undefined
let disposed = false
let revision = 0
const labels: Record<string, string> = { idle: '尚未检查', manual: '已查询官方发布版本', current: '已是最新版本', available: '发现新版本', queued: '准备更新', fetching: '下载更新', dependencies: '准备更新', validating: '检查更新', overlay: '准备更新', preparing: '准备更新', applying: '正在应用，页面可能短暂重连', applied: '更新完成', failed: '更新未完成', interrupted: '准备已中断', unavailable: '当前部署方式不可更新' }
const isBusy = (state: UpdateState) => ['queued', 'fetching', 'dependencies', 'validating', 'overlay', 'preparing', 'applying'].includes(state.phase)
const busy = computed(() => !!update.value && isBusy(update.value))
const canPreview = computed(() => {
  const state = update.value
  return canUpdate.value && !pending.value && !refreshing.value && state?.latestVersion
    && state.currentVersion && state.latestVersion !== state.currentVersion
    && (state.phase === 'available' || state.phase === 'manual')
})
const preview = computed(() => canPreview.value ? update.value?.releaseNotes : undefined)
function clearNotes() {
  clearTimeout(notesTimer)
  if (logMode.value === 'upgrade')
    logMode.value = null
  if (update.value?.releaseNotes)
    update.value = { ...update.value, releaseNotes: undefined }
}
function setUpdate(state: UpdateState) {
  update.value = state
  if (!state.releaseNotes)
    return
  const remaining = state.releaseNotes.expiresAt - Date.now()
  if (remaining > 0 && canUpdate.value)
    notesTimer = setTimeout(clearNotes, remaining)
  else
    clearNotes()
}
function openLog(mode: 'history' | 'upgrade', event: MouseEvent) {
  if (mode === 'upgrade' && (!preview.value || preview.value.expiresAt <= Date.now())) {
    clearNotes()
    return
  }
  logTrigger = event.currentTarget as HTMLElement | null
  logMode.value = mode
}
watch(logMode, (mode) => {
  if (!mode) {
    logTrigger?.focus?.()
    logTrigger = null
  }
}, { flush: 'post' })
watch(canUpdate, (permitted) => {
  if (!permitted)
    clearNotes()
}, { flush: 'sync' })
function scheduleRefresh() {
  clearTimeout(timer)
  if (!disposed && busy.value)
    timer = setTimeout(refresh, 5000)
}
async function refresh() {
  if (disposed || refreshing.value)
    return
  clearTimeout(timer)
  clearNotes()
  refreshing.value = true
  const ticket = revision
  try {
    const { data } = await api.get('/api/admin/program-update')
    if (!disposed && ticket === revision && !pending.value) {
      paneRejection.value = false
      allowed.value = data.access?.canUpdate === true
      setUpdate(data.update)
      error.value = ''
    }
  }
  catch (e: any) {
    if (!disposed && ticket === revision && !pending.value) {
      if (!busy.value || [401, 403].includes(e.response?.status))
        allowed.value = false
      if (!busy.value)
        error.value = '版本状态读取失败，请刷新重试'
    }
  }
  finally {
    refreshing.value = false
    scheduleRefresh()
  }
}
// A lost response can follow a completed check or an accepted install.
// Only read back, and do not treat a previous check as proof of installation.
async function recoverResponse(action: 'check' | 'install', ticket: number) {
  try {
    const { data } = await api.get('/api/admin/program-update', { errorFeedback: 'consumer' })
    if (disposed || ticket !== revision)
      return
    allowed.value = data.access?.canUpdate === true
    const next: UpdateState = data.update
    const fresh = (next.updatedAt ?? 0) > (update.value?.updatedAt ?? 0)
    const accepted = next.latestVersion === update.value?.latestVersion
      && (isBusy(next) || ['applied', 'failed', 'interrupted'].includes(next.phase))
    if (fresh && (action === 'check' || accepted)) {
      setUpdate(next)
      paneRejection.value = false
      return
    }
  }
  catch (e: any) {
    if (disposed || ticket !== revision)
      return
    if ([401, 403].includes(e.response?.status))
      allowed.value = false
  }
  paneRejection.value = true
  error.value = action === 'install'
    ? '安装结果暂时无法确认，请刷新状态，不要重复安装。'
    : '检查连接中断，请刷新状态。若仍没有新结果，请检查 Git 网络后重新检查。'
}
async function run(action: 'check' | 'install') {
  if (!canUpdate.value || pending.value || busy.value || (action === 'install' && !canInstall.value))
    return
  clearNotes()
  pending.value = true
  const ticket = ++revision
  error.value = ''
  try {
    const { data } = await api.post(`/api/admin/program-update/${action}`, {}, { timeout: 120000, errorFeedback: 'consumer' })
    if (!disposed && ticket === revision) {
      setUpdate(data.update)
      if (action === 'check')
        paneRejection.value = false
    }
  }
  catch (e: any) {
    if (!disposed && ticket === revision) {
      if ([401, 403].includes(e.response?.status))
        allowed.value = false
      if (action === 'install' && e.response?.status === 409 && e.response?.data?.reason === 'update_requires_existing_tmux')
        paneRejection.value = true
      if (!e.response || [502, 503, 504].includes(e.response.status)) {
        await recoverResponse(action, ticket)
        return
      }
      error.value = e.response.data?.error || '请求未完成，请刷新版本状态。'
    }
  }
  finally {
    pending.value = false
    revision++
    scheduleRefresh()
  }
}
onMounted(async () => {
  await refresh()
  if (!disposed && canUpdate.value && !busy.value && !update.value?.latestVersion && update.value?.phase !== 'unavailable')
    await run('check')
})
onUnmounted(() => {
  disposed = true
  revision++
  clearTimeout(timer)
  clearNotes()
})
</script>

<template>
  <section class="ui-card border rounded-2xl p-4 space-y-3" aria-label="程序更新">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h4 class="font-semibold">
          程序更新
        </h4>
        <p class="mt-1 text-sm opacity-75">
          查看当前版本，获取并安装可用更新。账号和设置会保留。
        </p>
      </div>
      <span class="rounded-full bg-gray-100 px-3 py-1 text-xs dark:bg-gray-800" role="status" aria-live="polite">{{ labels[update?.phase || 'idle'] || '正在检查' }}</span>
    </div>
    <div class="flex flex-wrap gap-x-6 gap-y-1 text-sm">
      <span>当前版本 <strong>{{ update?.currentVersion ? `v${update.currentVersion}` : '读取中' }}</strong></span>
      <span>最新版本 <strong>{{ update?.latestVersion ? `v${update.latestVersion}` : '待检查' }}</strong></span>
    </div>
    <p v-if="update?.message" class="text-sm">
      {{ update.message }}
    </p>
    <p v-if="!props.canUpdate || (update && !allowed)" class="text-sm opacity-80">
      需要管理员权限才能更新程序。
    </p>
    <p v-if="update?.installAllowed === false && update.installBlockedMessage" class="text-sm" role="status">
      {{ update.installBlockedMessage }}
    </p>
    <p v-if="error" class="text-sm text-red-600" role="alert">
      {{ error }}
    </p>
    <div class="flex flex-wrap gap-2">
      <BaseButton variant="secondary" :loading="refreshing" @click="refresh">
        刷新状态
      </BaseButton>
      <BaseButton v-if="canUpdate" variant="secondary" :loading="pending" :disabled="busy" @click="run('check')">
        检查新版本
      </BaseButton>
      <BaseButton variant="secondary" @click="openLog('history', $event)">
        查看更新历史
      </BaseButton>
      <BaseButton v-if="preview" variant="secondary" @click="openLog('upgrade', $event)">
        查看升级说明
      </BaseButton>
      <span v-else-if="canPreview" class="self-center text-sm opacity-75">升级说明暂不可用</span>
      <a v-if="update?.releasePage" class="self-center underline" :href="update.releasePage" target="_blank" rel="noopener noreferrer">官方发布页</a>
      <BaseButton v-if="canInstall && update" :disabled="pending || busy" @click="run('install')">
        更新到 {{ update.latestVersion ? `v${update.latestVersion}` : '最新版本' }}
      </BaseButton>
    </div>
    <p class="text-xs opacity-65">
      更新期间页面可能短暂重连，请等待完成。
    </p>
    <UpdateLogModal
      v-if="logMode === 'history' || (logMode === 'upgrade' && preview)"
      :show="true"
      :title="logMode === 'upgrade' ? `升级说明 · v${update?.latestVersion}` : undefined"
      :markdown="logMode === 'upgrade' ? preview?.markdown : undefined"
      @close="logMode = null"
    />
  </section>
</template>
