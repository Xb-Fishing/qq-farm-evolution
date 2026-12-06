<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import api from '@/api'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseSwitch from '@/components/ui/BaseSwitch.vue'

interface ScheduledRipenSettings {
  enabled: boolean
  time: string
  nextRunAt: number | null
  lastRun: { startedAt: number, status: string, message: string } | null
}

interface ScheduledRipenResponse {
  ok: boolean
  data?: ScheduledRipenSettings
  error?: string
}

const props = defineProps<{ accountId: string }>()
const endpoint = computed(() => `/api/accounts/${encodeURIComponent(props.accountId)}/scheduled-ripen`)
const settings = ref<ScheduledRipenSettings>()
const enabled = ref(false)
const time = ref('')
const loading = ref(true)
const saving = ref(false)
const error = ref('')
const notice = ref('')
const controller = new AbortController()

const timeValid = computed(() => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time.value))
const timeToSave = computed(() => !enabled.value && !timeValid.value ? settings.value?.time || '' : time.value)
const hasChanges = computed(() => settings.value && (enabled.value !== settings.value.enabled || timeToSave.value !== settings.value.time))
const canSave = computed(() => hasChanges.value && (timeValid.value || !enabled.value) && !loading.value && !saving.value)
const dateTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})
const statusLabels = new Map([
  ['running', '执行中'],
  ['success', '已完成'],
  ['partial', '部分完成'],
  ['skipped', '已跳过'],
  ['failed', '执行失败'],
  ['unknown', '结果待确认'],
])

function formatTime(timestamp: number) {
  return dateTime.format(timestamp)
}

function applySettings(response: ScheduledRipenResponse, fallback: string, keepDraft = false) {
  if (!response.ok || !response.data)
    throw new Error(response.error || fallback)
  settings.value = response.data
  if (!keepDraft) {
    enabled.value = response.data.enabled
    time.value = response.data.time
  }
}

function errorMessage(cause: unknown, fallback: string, interrupted = fallback) {
  const failure = cause as { response?: { data?: ScheduledRipenResponse }, request?: unknown } | null
  if (failure?.response)
    return failure.response.data?.error || fallback
  if (failure?.request)
    return interrupted
  return cause instanceof Error ? cause.message : fallback
}

async function loadSettings() {
  const fallback = '读取定时设置失败，请重试'
  loading.value = true
  error.value = ''
  notice.value = ''
  try {
    const { data } = await api.get<ScheduledRipenResponse>(endpoint.value, { errorFeedback: 'consumer', signal: controller.signal })
    if (!controller.signal.aborted)
      applySettings(data, fallback, Boolean(hasChanges.value))
  }
  catch (cause: unknown) {
    if (!controller.signal.aborted)
      error.value = errorMessage(cause, fallback)
  }
  finally {
    loading.value = false
  }
}

async function saveSettings() {
  if (!canSave.value)
    return
  const fallback = '保存定时设置失败，请重试'
  saving.value = true
  error.value = ''
  notice.value = ''
  try {
    const { data } = await api.put<ScheduledRipenResponse>(endpoint.value, { enabled: enabled.value, time: timeToSave.value }, { errorFeedback: 'consumer' })
    if (!controller.signal.aborted) {
      applySettings(data, fallback)
      notice.value = settings.value?.enabled ? '已保存每日定时催熟时间' : '已关闭定时催熟'
    }
  }
  catch (cause: unknown) {
    if (!controller.signal.aborted)
      error.value = errorMessage(cause, fallback, '未收到保存确认，请刷新结果核对')
  }
  finally {
    saving.value = false
  }
}

onMounted(loadSettings)
onUnmounted(() => controller.abort())
</script>

<template>
  <section aria-label="定时催熟并收获" class="border border-gray-200 rounded-lg bg-gray-50/70 p-3 text-sm dark:border-gray-700 dark:bg-gray-900/20">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h4 class="text-gray-900 font-medium dark:text-gray-100">
        定时催熟并收获
      </h4>
      <BaseButton v-if="settings || error" size="sm" variant="ghost" :disabled="loading || saving" @click="loadSettings">
        {{ settings ? '刷新结果' : '重新读取' }}
      </BaseButton>
    </div>
    <p class="mt-1 text-xs text-gray-600 dark:text-gray-400">
      每天按北京时间处理自己的合资格主地块，只用现有有机肥。确认生长有进展且肥料和施肥次数充足时才继续，成熟即收，未熟留田；回执不明或无进展时停止施肥。定时任务独立于常规施肥，不购买肥料，收获仍遵循大号小号的关联规则，错过时间不补执行。
    </p>
    <p v-if="loading" role="status" class="mt-3 text-gray-600 dark:text-gray-400">
      正在读取定时设置…
    </p>
    <p v-if="error" role="alert" class="mt-2 text-red-600 dark:text-red-400">
      {{ error }}
    </p>
    <template v-if="settings">
      <form class="mt-3" @submit.prevent="saveSettings">
        <fieldset :disabled="loading || saving" class="flex flex-wrap items-end gap-3">
          <BaseSwitch v-model="enabled" label="启用每日定时催熟" class="min-h-9" />
          <label class="flex flex-col gap-1 text-gray-700 dark:text-gray-300">
            执行时间（北京时间，UTC+8）
            <input
              v-model="time"
              type="time"
              step="60"
              :required="enabled"
              class="min-h-9 w-full border border-gray-200 rounded-md bg-white px-2 dark:border-gray-700 dark:bg-gray-800"
            >
          </label>
          <BaseButton type="submit" variant="primary" size="sm" :loading="saving" :disabled="!canSave">
            保存定时设置
          </BaseButton>
        </fieldset>
      </form>
      <dl class="mt-3 space-y-1">
        <div class="flex flex-wrap items-baseline gap-x-2">
          <dt class="text-gray-600 dark:text-gray-400">
            下次执行（北京时间）
          </dt>
          <dd>{{ !settings.enabled ? '已关闭' : settings.nextRunAt == null ? '暂无安排' : formatTime(settings.nextRunAt) }}</dd>
        </div>
        <div class="flex flex-wrap items-baseline gap-x-2">
          <dt class="text-gray-600 dark:text-gray-400">
            上次结果（北京时间）
          </dt>
          <dd v-if="settings.lastRun" class="break-words">
            {{ formatTime(settings.lastRun.startedAt) }} · {{ statusLabels.get(settings.lastRun.status) || '结果待确认' }}
            <span v-if="settings.lastRun.message"> · {{ settings.lastRun.message }}</span>
          </dd>
          <dd v-else>
            暂无执行记录
          </dd>
        </div>
      </dl>
      <p v-if="notice" role="status" class="mt-2 text-gray-600 dark:text-gray-400">
        {{ notice }}
      </p>
    </template>
  </section>
</template>
