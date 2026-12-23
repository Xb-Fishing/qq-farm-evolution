<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import api from '@/api'
import BaseButton from '@/components/ui/BaseButton.vue'

const emit = defineEmits<{ ready: [value: { code: string, nickname: string }] }>()
const enabled = ref(false)
const configured = ref(false)
const busy = ref(false)
const state = ref('idle')
const message = ref('正在检查 QQ 扫码是否可用…')
const qrImage = ref('')
let provider: 'napcat' | 'gateway' | '' = ''
let taskId = ''
let deadline = 0
let generation = 0
let mounted = true
let codeRequested = false
let controller: AbortController | null = null
let pollTimer: ReturnType<typeof setTimeout> | undefined
let expiryTimer: ReturnType<typeof setTimeout> | undefined

function qrApi(action: string) {
  return provider === 'gateway' ? `/api/qq-login/${action}` : `/api/qq-login/napcat/${action}`
}
function sessionKey() {
  try {
    return typeof localStorage === 'undefined' ? '' : localStorage.getItem('admin_token') || ''
  }
  catch {
    return ''
  }
}
const openedSession = sessionKey()
let sessionInvalidated = false
function invalidateSession() {
  if (sessionInvalidated)
    return
  sessionInvalidated = true
  generation++
  controller?.abort()
  stopTimers()
  qrImage.value = ''
  busy.value = false
  enabled.value = false
  state.value = 'session_changed'
  message.value = '面板登录会话已变化，请重新打开 QQ 扫码'
}
function sessionChanged() {
  if (sessionKey() !== openedSession)
    invalidateSession()
}
function options(signal?: AbortSignal, timeout = 20000, cleanup = false) {
  const requestGeneration = generation
  return {
    signal,
    timeout,
    errorFeedback: 'consumer' as const,
    // 扫码会话内的 401/403 就地处理，避免共享拦截器误清掉新的面板登录会话。
    validateStatus: (status: number) => (status >= 200 && status < 300) || status === 401 || status === 403,
    transformRequest: [(body: any, headers: any) => {
      if (sessionKey() !== openedSession || (!cleanup && !current(requestGeneration))) {
        sessionChanged()
        throw Object.assign(new Error('已取消'), { code: 'ERR_CANCELED' })
      }
      if (openedSession)
        headers['x-admin-token'] = openedSession
      if (body === undefined)
        return body
      headers['Content-Type'] = 'application/json'
      return JSON.stringify(body)
    }],
  }
}
function requirePanelSession(response: { status?: number }) {
  if (response.status === 401 || response.status === 403) {
    invalidateSession()
    message.value = '面板登录已失效，请重新登录后再扫码'
    return false
  }
  return true
}
function stopTimers() {
  clearTimeout(pollTimer)
  clearTimeout(expiryTimer)
}
async function cancelRemote(id: string) {
  const result = await api.post(qrApi('cancel'), { taskId: id }, options(undefined, 20000, true))
  if (result.data?.ok !== true || result.data.data?.cancelled !== true)
    throw new Error('cancel unconfirmed')
}
function current(g: number) {
  sessionChanged()
  return mounted && !sessionInvalidated && g === generation
}
function friendlyError(error: any, fallback: string) {
  const message = typeof error?.message === 'string' ? error.message.trim() : ''
  return message && message.length <= 120 && /[\u4E00-\u9FFF]/.test(message) ? message : fallback
}
function taskError(result: { data?: any }, fallback: string) {
  const error = typeof result.data?.error === 'string' ? result.data.error.trim() : ''
  // 只展示后端约定的中文错误提示，避免把上游响应或网络异常原文渲染到页面。
  return new Error(error && error.length <= 120 && /[\u4E00-\u9FFF]/.test(error) ? error : fallback)
}
function displayTask(data: any) {
  const needsQr = ['waiting_scan', 'scanned'].includes(data?.status)
  const validQrImage = typeof data?.qrImage === 'string' && data.qrImage.length <= 2800000
    && /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(data.qrImage)
  if (typeof data?.taskId !== 'string' || !data.taskId || typeof data.expiresAt !== 'number'
    || !Number.isFinite(data.expiresAt) || data.expiresAt <= Date.now() || data.expiresAt > Date.now() + 180000
    || !['waiting_scan', 'scanned', 'confirmed', 'cancelled', 'expired', 'failed'].includes(data.status)
    || (needsQr ? !validQrImage : (data.qrImage !== '' && !validQrImage))) {
    throw new Error('invalid task')
  }
  if (taskId && taskId !== data.taskId)
    throw new Error('task changed')
  taskId = data.taskId
  deadline = deadline ? Math.min(deadline, data.expiresAt) : data.expiresAt
  state.value = data.status
  qrImage.value = ['waiting_scan', 'scanned'].includes(data.status) ? data.qrImage : ''
  message.value = ({
    waiting_scan: '请使用手机 QQ 扫码登录',
    scanned: '已扫码，请在手机 QQ 中确认登录',
    confirmed: '扫码已确认，正在获取登录 Code…',
    cancelled: '扫码已取消',
    expired: '二维码已过期，请重新获取',
    failed: '扫码失败，请重新获取二维码',
  } as Record<string, string>)[data.status]!
  const g = generation
  clearTimeout(expiryTimer)
  if (data.status === 'confirmed') {
    if (!busy.value)
      void getCode(g)
    return
  }
  if (!['waiting_scan', 'scanned'].includes(data.status)) {
    taskId = ''
    clearTimeout(pollTimer)
    return
  }
  expiryTimer = setTimeout(() => {
    if (current(g))
      void expire()
  }, Math.max(1, deadline - Date.now()))
  queuePoll(g)
}
async function expire() {
  await cancel('二维码已过期，请重新获取')
}
function queuePoll(g: number) {
  clearTimeout(pollTimer)
  if (current(g) && ['waiting_scan', 'scanned'].includes(state.value))
    pollTimer = setTimeout(() => { void poll(g) }, 2000)
}
async function poll(g: number) {
  if (!current(g))
    return
  if (Date.now() >= deadline) {
    await expire()
    return
  }
  controller = new AbortController()
  try {
    const result = await api.post(qrApi('status'), { taskId }, options(controller.signal))
    if (!current(g))
      return
    if (!requirePanelSession(result))
      return
    if (Date.now() >= deadline) {
      await expire()
      return
    }
    if (result.data?.ok !== true)
      throw taskError(result, '扫码状态查询失败，请重新获取二维码')
    displayTask(result.data.data)
  }
  catch (error: any) {
    if (current(g)) {
      stopTimers()
      qrImage.value = ''
      taskId = ''
      state.value = 'error'
      message.value = friendlyError(error, '扫码状态查询失败，请重新获取二维码')
    }
  }
}
async function create() {
  if (!enabled.value || busy.value)
    return
  const g = ++generation
  controller?.abort()
  stopTimers()
  const oldTaskId = taskId
  taskId = ''
  deadline = 0
  codeRequested = false
  qrImage.value = ''
  busy.value = true
  state.value = 'creating'
  message.value = provider === 'gateway'
    ? '正在通过授权网关获取二维码…'
    : '正在用 NapCat 静默登录并刷新二维码…'
  controller = new AbortController()
  try {
    if (oldTaskId) {
      await cancelRemote(oldTaskId)
      if (!current(g))
        return
    }
    const result = await api.post(qrApi('create'), {}, options(controller.signal, provider === 'napcat' ? 50000 : 20000))
    const id = result.data?.data?.taskId
    if (!current(g)) {
      if (typeof id === 'string' && id)
        await cancelRemote(id).catch(() => {})
      return
    }
    if (!requirePanelSession(result))
      return
    if (typeof id === 'string' && id)
      taskId = id
    if (result.data?.ok !== true)
      throw taskError(result, '获取 QQ 二维码失败，请检查设置后重试')
    displayTask(result.data.data)
  }
  catch (error: any) {
    if (current(g)) {
      stopTimers()
      qrImage.value = ''
      taskId = ''
      state.value = 'error'
      message.value = friendlyError(error, '获取 QQ 二维码失败，请检查设置后重试')
    }
  }
  finally {
    if (current(g)) {
      busy.value = false
      if (state.value === 'confirmed' && !codeRequested)
        void getCode(g)
    }
  }
}
async function getCode(g: number) {
  if (state.value !== 'confirmed' || codeRequested || busy.value || !taskId)
    return
  if (Date.now() >= deadline) {
    await expire()
    return
  }
  codeRequested = true
  busy.value = true
  stopTimers()
  message.value = '扫码成功，正在获取登录 Code…'
  // 绝对过期时间在取码请求期间仍然生效。
  expiryTimer = setTimeout(() => {
    if (current(g))
      void expire()
  }, Math.max(1, deadline - Date.now()))
  controller = new AbortController()
  const timeout = provider === 'gateway' ? 100000 : 40000
  try {
    const result = await api.post(qrApi('code'), { taskId }, options(controller.signal, timeout))
    if (!current(g))
      return
    if (!requirePanelSession(result))
      return
    const code = result.data?.data?.code
    if (Date.now() >= deadline || result.data?.ok !== true || typeof code !== 'string' || !code.trim() || code.length > 512)
      throw taskError(result, '获取登录 Code 失败，请重新获取二维码')
    stopTimers()
    taskId = ''
    state.value = 'done'
    emit('ready', { code, nickname: typeof result.data.data.nickname === 'string' ? result.data.data.nickname : '' })
  }
  catch (error: any) {
    if (current(g)) {
      stopTimers()
      qrImage.value = ''
      taskId = ''
      state.value = 'error'
      message.value = friendlyError(error, '获取登录 Code 失败，请重新获取二维码')
    }
  }
  finally {
    if (current(g))
      busy.value = false
  }
}
async function cancel(reason = '已取消 QQ 扫码') {
  const g = ++generation
  controller?.abort()
  stopTimers()
  qrImage.value = ''
  busy.value = true
  const id = taskId
  state.value = 'cancelling'
  try {
    if (!id)
      throw new Error('no task')
    await cancelRemote(id)
    if (current(g)) {
      taskId = ''
      state.value = 'idle'
      message.value = reason
    }
  }
  catch {
    if (current(g)) {
      taskId = ''
      state.value = 'idle'
      message.value = reason
    }
  }
  finally {
    if (current(g))
      busy.value = false
  }
}
onMounted(async () => {
  if (typeof window !== 'undefined')
    window.addEventListener('storage', sessionChanged)
  const g = generation
  controller = new AbortController()
  try {
    const result = await api.get('/api/qq-login/napcat/config', options(controller.signal))
    if (!current(g))
      return
    if (!requirePanelSession(result))
      return
    const napcatData = result.data?.ok === true ? result.data.data : null
    const napcatReady = napcatData?.enabled === true && napcatData.adminOnly !== true
    let gatewayReady = false
    try {
      const gatewayResult = await api.get('/api/qq-login/config', options(controller.signal))
      if (!current(g))
        return
      if (!requirePanelSession(gatewayResult))
        return
      gatewayReady = gatewayResult.data?.ok === true && gatewayResult.data.data?.enabled === true
    }
    catch {
      if (!current(g))
        return
    }
    provider = napcatReady ? 'napcat' : gatewayReady ? 'gateway' : ''
    enabled.value = !!provider
    if (provider === 'napcat') {
      message.value = '请使用未登录的专用 NapCat。扫码取码成功后将填入 Code 并请求重启该实例。'
    }
    else if (provider === 'gateway') {
      message.value = '点击「获取QQ二维码」通过授权网关扫码；扫码成功后会自动填入 Code'
    }
    else {
      message.value = 'QQ 扫码取码服务尚未配置或已关闭：请在「设置 → 用户管理 → 扫码」中配置 NapCat 或授权网关；单账号 HTTPAPI 请在编辑已有账号时单独配置'
    }
  }
  catch {
    if (current(g))
      message.value = '无法读取 QQ 扫码配置，可使用手动填码'
  }
  finally {
    if (current(g))
      configured.value = true
  }
})
onUnmounted(() => {
  if (typeof window !== 'undefined')
    window.removeEventListener('storage', sessionChanged)
  mounted = false
  generation++
  controller?.abort()
  stopTimers()
  qrImage.value = ''
  if (taskId)
    void cancelRemote(taskId).catch(() => {})
})
</script>

<template>
  <div class="min-w-0 break-words space-y-4" :style="{ color: 'var(--theme-text)' }">
    <p role="status" aria-live="polite" class="text-sm">
      {{ message }}
    </p>
    <img v-if="qrImage" :src="qrImage" alt="QQ 登录二维码" class="mx-auto h-auto max-w-full w-56 rounded bg-white p-2">
    <div class="flex flex-wrap gap-2">
      <BaseButton
        class="min-h-11"
        :disabled="!configured || !enabled || busy"
        :loading="busy && (state === 'creating' || state === 'confirmed')"
        @click="create"
      >
        {{ qrImage || taskId ? '刷新二维码' : '获取QQ二维码' }}
      </BaseButton>
      <BaseButton v-if="taskId" class="min-h-11" variant="secondary" :disabled="busy || state === 'cancelling'" @click="cancel()">
        取消扫码
      </BaseButton>
    </div>
    <p class="text-xs opacity-70">
      扫码登录成功后会自动获取 Code 并填入手动表单，请检查账号信息后点击保存。不会自动添加或连接账号。
    </p>
  </div>
</template>
