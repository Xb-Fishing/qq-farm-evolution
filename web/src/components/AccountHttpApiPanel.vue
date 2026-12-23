<script setup lang="ts">
import { computed, ref } from 'vue'
import api from '@/api'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseSwitch from '@/components/ui/BaseSwitch.vue'
import BaseTextarea from '@/components/ui/BaseTextarea.vue'
import { useAccountStore } from '@/stores/account'

const props = defineProps<{
  accountId: string
  initialEnabled?: boolean
  initialUrl?: string
}>()

const emit = defineEmits<{
  (e: 'code-updated', value: { code: string }): void
}>()

const accountStore = useAccountStore()
const enabled = ref(props.initialEnabled === true)
const url = ref(typeof props.initialUrl === 'string' ? props.initialUrl : '')
const savedEnabled = ref(enabled.value)
const savedUrl = ref(url.value.trim())
const saving = ref(false)
const fetching = ref(false)
const error = ref('')
const notice = ref('')

const busy = computed(() => saving.value || fetching.value)
const dirty = computed(() => enabled.value !== savedEnabled.value || url.value.trim() !== savedUrl.value)

function responseText(error: any, fallback: string) {
  const data = error?.response?.data
  const value = typeof data?.error === 'string' ? data.error
    : typeof data?.message === 'string' ? data.message
      : typeof error?.message === 'string' ? error.message : ''
  return /[\u4e00-\u9fff]/.test(value) ? value : fallback
}

async function saveConfig(showNotice = true): Promise<boolean> {
  if (saving.value)
    return false
  const nextEnabled = enabled.value === true
  const nextUrl = url.value.trim()
  if (nextEnabled && !nextUrl) {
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
      httpApiUrl: nextUrl,
    }, { timeout: 15000 })
    if (result.data?.ok !== true)
      throw new Error(responseText({ response: result }, '保存 HTTPAPI 设置失败'))
    const saved = result.data.data || {}
    savedEnabled.value = saved.httpApiEnabled === true
    savedUrl.value = typeof saved.httpApiUrl === 'string' ? saved.httpApiUrl : nextUrl
    enabled.value = savedEnabled.value
    url.value = savedUrl.value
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
  fetching.value = true
  error.value = ''
  notice.value = ''
  try {
    const result = await api.post(`/api/accounts/${encodeURIComponent(props.accountId)}/httpapi-code`, {}, { timeout: 60000 })
    const data = result.data?.data
    if (result.data?.ok !== true || typeof data?.code !== 'string' || !data.code.trim())
      throw new Error(responseText({ response: result }, 'HTTPAPI 取码或启动失败'))
    emit('code-updated', { code: data.code })
    notice.value = data.queued
      ? '已获取新 Code 并提交重启账号，请稍候查看连接状态'
      : '已获取新 Code 并提交启动账号'
    await accountStore.fetchAccounts().catch(() => {})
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
  <div class="mt-4 min-w-0 space-y-3 border-t pt-4" style="border-color: var(--surface-border)">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h5 class="flex items-center gap-2 text-sm font-semibold text-gray-900 dark:text-gray-100">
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
        适用于服务器长期挂机的 QQ Bot。开启后当前账号掉线或 Code 失效会自动用此地址取码、写回账号并启动；也可直接点击下方按钮取码并启动。
      </p>
    </div>
    <BaseTextarea
      v-model="url"
      label="HTTPAPI 请求地址（完整 send_packet 地址）"
      :rows="3"
      :disabled="busy"
      placeholder="http://192.168.0.103:3001/send_packet?access_token=...&cmd=LightAppSvc.mini_program_auth.GetCode&data=..."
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