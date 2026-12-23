<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue'
import api from '@/api'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseInput from '@/components/ui/BaseInput.vue'
import BaseSwitch from '@/components/ui/BaseSwitch.vue'
import { useAccountStore } from '@/stores/account'

const props = defineProps<{
  accountId: string
  initialEnabled?: boolean
  initialConfigured?: boolean
}>()

const emit = defineEmits<{
  (e: 'codeUpdated', value: { code: string }): void
}>()

const accountStore = useAccountStore()
const enabled = ref(props.initialEnabled === true)
const url = ref('')
const accountId = props.accountId
const session = localStorage.getItem('admin_token')
const request = new AbortController()
onUnmounted(() => request.abort())
function current() {
  return !request.signal.aborted && accountId === props.accountId && !!session && localStorage.getItem('admin_token') === session
}
function options(timeout: number) {
  return {
    timeout,
    signal: request.signal,
    errorFeedback: 'consumer' as const,
    validateStatus: (status: number) => (status >= 200 && status < 300) || status === 401 || status === 403,
    transformRequest: [(body: unknown, headers: Record<string, string>) => {
      if (!current())
        throw new Error('面板会话已变化，请重新打开账号')
      headers['x-admin-token'] = session!
      headers['Content-Type'] = 'application/json'
      return JSON.stringify(body)
    }],
  }
}
const savedEnabled = ref(enabled.value)
const configured = ref(props.initialConfigured === true)
const saving = ref(false)
const fetching = ref(false)
const error = ref('')
const notice = ref('')

const busy = computed(() => saving.value || fetching.value)
const dirty = computed(() => enabled.value !== savedEnabled.value || url.value.trim() !== '')

function responseText(error: any, fallback: string) {
  const data = error?.response?.data
  const value = typeof data?.error === 'string'
    ? data.error
    : typeof data?.message === 'string'
      ? data.message
      : typeof error?.message === 'string' ? error.message : ''
  return /[\u4E00-\u9FFF]/.test(value) ? value : fallback
}

async function saveConfig(showNotice = true): Promise<boolean> {
  if (saving.value || !current())
    return false
  const nextEnabled = enabled.value === true
  const nextUrl = url.value.trim()
  if (nextEnabled && !nextUrl && !configured.value) {
    error.value = '开启 HTTPAPI 时请填写请求地址'
    notice.value = ''
    return false
  }
  saving.value = true
  error.value = ''
  notice.value = ''
  try {
    const result = await api.post(`/api/accounts/${encodeURIComponent(props.accountId)}/httpapi`, {
      httpApiEnabled: nextEnabled,
      ...(nextUrl || !nextEnabled ? { httpApiUrl: nextUrl } : {}),
    }, options(15000))
    if (!current())
      return false
    if (result.data?.ok !== true)
      throw new Error(responseText({ response: result }, '保存 HTTPAPI 设置失败'))
    const saved = result.data.data || {}
    savedEnabled.value = saved.httpApiEnabled === true
    configured.value = saved.httpApiConfigured === true
    enabled.value = savedEnabled.value
    url.value = ''
    await accountStore.fetchAccounts().catch(() => {})
    if (showNotice)
      notice.value = savedEnabled.value ? '已保存当前账号的 HTTPAPI 设置' : '已保存：当前账号 HTTPAPI 已关闭'
    return true
  }
  catch (err: any) {
    error.value = responseText(err, '保存 HTTPAPI 设置失败，请检查地址后重试')
    return false
  }
  finally {
    saving.value = false
  }
}

async function saveOnly() {
  if (busy.value)
    return
  await saveConfig(true)
}

async function fetchAndStart() {
  if (busy.value)
    return
  if (!enabled.value) {
    error.value = '请先开启当前账号的 HTTPAPI 设置'
    notice.value = ''
    return
  }
  if (dirty.value || !savedEnabled.value) {
    const saved = await saveConfig(false)
    if (!saved)
      return
  }
  if (!current())
    return
  fetching.value = true
  error.value = ''
  notice.value = ''
  try {
    const result = await api.post(`/api/accounts/${encodeURIComponent(props.accountId)}/httpapi-code`, {}, options(60000))
    if (!current())
      return
    const data = result.data?.data
    if (result.data?.ok !== true || data?.started !== true || String(data.accountId) !== accountId)
      throw new Error(responseText({ response: result }, 'HTTPAPI 取码或启动失败'))

    notice.value = data.queued
      ? '已获取新 Code 并提交重启账号，请稍候查看连接状态'
      : '已获取新 Code 并提交启动账号'
    await accountStore.fetchAccounts().catch(() => {})
    const account = accountStore.accounts.find(row => String(row.id) === accountId)
    if (current() && account?.code)
      emit('codeUpdated', { code: account.code })
  }
  catch (err: any) {
    error.value = responseText(err, 'HTTPAPI 取码或启动失败，请检查地址和网络')
  }
  finally {
    fetching.value = false
  }
}
</script>

<template>
  <div class="mt-4 min-w-0 border-t pt-4 space-y-3" style="border-color: var(--surface-border)">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h5 class="flex items-center gap-2 text-sm text-gray-900 font-semibold dark:text-gray-100">
        <div class="i-carbon-api" />
        单账号 HTTPAPI 取码
      </h5>
      <span class="rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-500 dark:bg-gray-700 dark:text-gray-300">
        仅当前账号
      </span>
    </div>
    <div class="rounded-lg bg-gray-50 p-3 dark:bg-gray-700/40">
      <BaseSwitch
        v-model="enabled"
        label="启用当前账号 HTTPAPI"
        :disabled="busy"
      />
      <p class="mt-2 text-xs text-gray-500 dark:text-gray-400">
        请确认取码服务已登录当前 QQ。开启后，允许自动登录的账号掉线时会从此地址取码并尝试恢复。
      </p>
    </div>
    <BaseInput
      v-model="url"
      label="HTTPAPI 请求地址（完整 send_packet 地址）"
      type="password"
      autocomplete="off"
      :disabled="busy"
      :placeholder="configured ? '地址已保存，留空沿用。关闭时留空可清除' : '粘贴可信服务的完整取码地址'"
    />
    <div class="flex flex-wrap gap-2">
      <BaseButton
        variant="secondary"
        size="sm"
        :loading="saving"
        :disabled="busy"
        @click="saveOnly"
      >
        保存 HTTPAPI 设置
      </BaseButton>
      <BaseButton
        variant="primary"
        size="sm"
        :loading="fetching"
        :disabled="busy"
        @click="fetchAndStart"
      >
        HTTPAPI 取码并启动
      </BaseButton>
    </div>
    <p v-if="notice" role="status" class="text-xs text-green-600 dark:text-green-400">
      {{ notice }}
    </p>
    <p v-else-if="error" role="alert" class="text-xs text-red-600 dark:text-red-400">
      {{ error }}
    </p>
    <p v-else class="text-xs text-gray-500 dark:text-gray-400">
      默认关闭且地址为空。尚未保存的修改会先自动保存，再取码并启动当前账号。
    </p>
  </div>
</template>
